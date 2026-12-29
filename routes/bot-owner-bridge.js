import crypto from "crypto";
import { ownerTokenFor } from "../bot-service/config.js";
import { purchaseServerClaim, provisionServerClaim, publicServerCatalog } from "../services/server-claims.js";

/**
 * A deployed WhatsApp bot is given OWNER_UID + OWNER_TOKEN when it is created (see bot-service/bots.js
 * buildConfigVars). OWNER_TOKEN is an HMAC of OWNER_UID, so the bot can prove whose account it belongs to without
 * ever holding the website's own session cookie or the bot-service's internal key. Nothing here trusts a plain
 * uid on its own -- it must come with the matching token, computed from a secret only the website knows.
 */
function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function registerBotOwnerBridgeRoutes(app, {
  db, botServiceFetch, SimpleRateLimiter, getUserProfile, isAdminEmail, isVerificationActive, isBusinessActive, config, otpGuard = async () => {},
}) {
  // Keyed by the owner's uid (not just IP): many different users' bots legitimately share one hosting
  // provider's outbound IPs, and keying by IP alone would let one busy bot rate-limit everyone else's.
  const limiter = new SimpleRateLimiter(20, 10_000, (req) => req.body?.uid || req.ip, "Too many requests. Please try again shortly.");
  const write = limiter.middleware ? limiter.middleware() : (req, res, next) => next();

  // Two checks on every call: the token belongs to this exact server, and that server is linked to the account
  // owner's WhatsApp number. Pairing someone else's number to a server never gives them control of the account.
  async function auth(req, res, next) {
    const uid = String(req.body?.uid || "").trim();
    const token = String(req.body?.token || "").trim();
    const botId = String(req.body?.botId || "").trim();
    if (!uid || !token || !botId) return res.status(401).json({ error: "Redeploy this server from the website to use server commands." });
    if (!safeEqualHex(token, ownerTokenFor(config, uid, botId))) return res.status(401).json({ error: "Invalid credentials." });
    try {
      const linked = String((await db.collection("botOwners").doc(uid).get()).data()?.phoneNumber || "");
      if (!linked) return res.status(403).json({ error: "Set your owner WhatsApp number on the website first (Deploy Bot > your server > Settings)." });
      const { bots = [] } = await botServiceFetch(`/internal/bots?${new URLSearchParams({ uid })}`);
      const mine = bots.find((bot) => bot.id === botId);
      if (!mine || String(mine.phoneNumber || "") !== linked) return res.status(403).json({ error: "Only the account owner's WhatsApp number can manage servers." });
    } catch {
      return res.status(503).json({ error: "Ownership could not be checked. Try again shortly." });
    }
    req.ownerUid = uid;
    next();
  }

  async function ownerContext(uid) {
    const profile = await getUserProfile(uid).catch(() => null);
    const isAdmin = isAdminEmail(profile?.email);
    const isPlanKnown = !!profile;
    const plan = isAdmin ? "admin" : isBusinessActive(profile) ? "business" : isVerificationActive(profile) ? "premium" : "free";
    // An unreadable profile must not be sent as "free": the bot service would downgrade the account's servers.
    const planQuery = isPlanKnown ? { plan } : {};
    return { profile, isAdmin, planQuery, entitlements: { isPremium: !!isVerificationActive(profile), isBusiness: !!isBusinessActive(profile) } };
  }

  // Minimal, WhatsApp-friendly shape -- no internal Heroku app names or deployment ids go anywhere near a chat.
  const forChat = (bot) => ({
    id: bot.id, name: bot.serverNo && bot.name && bot.name !== `Server ${bot.serverNo}` ? `${bot.name} (Server ${bot.serverNo})` : bot.name || bot.phoneNumber || bot.id, status: bot.status, mode: bot.mode,
    planLabel: bot.planLabel, phoneNumber: bot.phoneNumber || null,
    pairingCode: bot.pairingCode || null, pairingCodeAt: bot.pairingCodeAt || null, lastError: bot.lastError || null,
  });
  const creating = new Map(); // uid -> time of the last create, so a double tap cannot buy two servers

  app.post("/api/internal/bot-owner/servers", write, auth, async (req, res) => {
    try {
      const { planQuery } = await ownerContext(req.ownerUid);
      const data = await botServiceFetch(`/internal/bots?${new URLSearchParams({ uid: req.ownerUid, ...planQuery })}`);
      res.json({ servers: (data.bots || data.servers || []).map(forChat) });
    } catch (err) { res.status(err.status || 500).json({ error: "Could not load your servers." }); }
  });

  app.post("/api/internal/bot-owner/plans", write, auth, async (req, res) => {
    try {
      const { entitlements } = await ownerContext(req.ownerUid);
      res.json({ plans: publicServerCatalog(entitlements).filter((p) => p.available && p.automated) });
    } catch { res.status(500).json({ error: "Could not load the plan list." }); }
  });

  app.post("/api/internal/bot-owner/servers/create", write, auth, async (req, res) => {
    const planId = String(req.body?.planId || "").trim();
    if (Date.now() - (creating.get(req.ownerUid) || 0) < 30_000) return res.status(409).json({ error: "A server was just requested. Check .server before trying again." });
    creating.set(req.ownerUid, Date.now());
    try {
      const { isAdmin, entitlements } = await ownerContext(req.ownerUid);
      const claim = await purchaseServerClaim(db, req.ownerUid, planId, entitlements, { isAdmin });
      const done = await provisionServerClaim(db, botServiceFetch, req.ownerUid, claim);
      res.json({ ok: true, claimId: claim.claimId, coinCost: claim.coinCost, server: done.server });
    } catch (err) {
      creating.delete(req.ownerUid);
      if (err && Number.isInteger(err.status)) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      res.status(500).json({ error: "Could not create that server." });
    }
  });

  app.post("/api/internal/bot-owner/servers/:id/pair", write, auth, async (req, res) => {
    try {
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/status?${new URLSearchParams({ uid: req.ownerUid })}`);
      res.json(forChat(data));
    } catch (err) { res.status(err.status || 500).json({ error: "Could not reach that server." }); }
  });

  // Triggered when the owner taps UPDATE BOT. Reuses the exact same redeploy call the website's own "Redeploy"
  // button already uses (bots.deployToServer / POST /internal/bots/:id/deploy): same env vars, same session
  // handling, same everything -- this never re-implements redeploy, only triggers the proven path.
  app.post("/api/internal/bot-owner/servers/:id/update", write, auth, async (req, res) => {
    try {
      await otpGuard({ uid: req.ownerUid, botId: req.params.id, action: ".botupdate" });
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/redeploy`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid }) });
      res.json({ ok: true, ...data });
    } catch (err) {
      if (err && Number.isInteger(err.status)) return res.status(err.status).json({ error: err.message });
      res.status(500).json({ error: "The update could not be completed. Nothing was changed." });
    }
  });

  // .pair <number> on an empty server: puts the bot on it, exactly like the website's Deployment step.
  app.post("/api/internal/bot-owner/servers/:id/deploy", write, auth, async (req, res) => {
    try {
      const { isAdmin } = await ownerContext(req.ownerUid);
      await otpGuard({ uid: req.ownerUid, botId: req.params.id, number: String(req.body?.phoneNumber || ""), action: ".pair", isAdmin });
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/deploy`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid, phoneNumber: String(req.body?.phoneNumber || ""), isAdmin }) });
      res.json({ ok: true, ...data });
    } catch (err) { res.status(err.status || 500).json({ error: err.message || "Could not deploy on that server." }); }
  });

  app.post("/api/internal/bot-owner/servers/:id/rename", write, auth, async (req, res) => {
    try {
      await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/settings`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid, config: { SERVER_NAME: String(req.body?.name || "") } }) });
      res.json({ ok: true });
    } catch (err) { res.status(err.status || 500).json({ error: err.message || "Could not rename the server." }); }
  });

  // A server reporting its own settings. Its token is enough: it can only read and write this one server's switches.
  app.post("/api/internal/bot-owner/state", write, async (req, res) => {
    const { uid, token, botId, config: state } = req.body || {};
    if (!uid || !botId || !safeEqualHex(String(token || ""), ownerTokenFor(config, String(uid), String(botId)))) return res.status(401).json({ error: "Invalid credentials." });
    try { res.json(await botServiceFetch(`/internal/bots/${encodeURIComponent(botId)}/state`, { method: "POST", body: JSON.stringify({ uid, config: state }) })); }
    catch (err) { res.status(err.status || 500).json({ error: "Could not sync settings." }); }
  });

  const ACTIONS = new Set(["start", "stop", "restart", "delete"]);
  app.post("/api/internal/bot-owner/servers/:id/:action", write, auth, async (req, res) => {
    const action = String(req.params.action || "");
    if (!ACTIONS.has(action)) return res.status(404).json({ error: "Unknown action." });
    try {
      if (action === "start" || action === "restart") await otpGuard({ uid: req.ownerUid, botId: req.params.id, action: `.serverdo ${action}` });
      const path = action === "delete" ? `/internal/bots/${encodeURIComponent(req.params.id)}` : `/internal/bots/${encodeURIComponent(req.params.id)}/${action}`;
      const data = await botServiceFetch(`${path}?${new URLSearchParams({ uid: req.ownerUid })}`, action === "delete" ? { method: "DELETE" } : { method: "POST", body: JSON.stringify({ uid: req.ownerUid }) });
      res.json({ ok: true, ...data });
    } catch (err) { res.status(err.status || 500).json({ error: err.message || "That action could not be completed." }); }
  });
}
