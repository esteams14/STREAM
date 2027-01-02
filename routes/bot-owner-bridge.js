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

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
const safeMessage = (err, fallback) => (Number.isInteger(err?.status) && err.message) || fallback;

export function registerBotOwnerBridgeRoutes(app, {
  db, botServiceFetch, SimpleRateLimiter, getUserProfile, isAdminEmail, isVerificationActive, isBusinessActive, config,
}) {
  // Keyed by the owner's uid (not just IP): many different users' bots legitimately share one hosting
  // provider's outbound IPs, and keying by IP alone would let one busy bot rate-limit everyone else's.
  // Applied only after the credentials check, so nobody can use up another owner's limit by sending their uid.
  const limiter = new SimpleRateLimiter(20, 10_000, (req) => req.ownerUid || req.ip, "Too many requests. Please try again shortly.");
  const write = limiter.middleware ? limiter.middleware() : (req, res, next) => next();
  const requireSignature = String(process.env.BOT_OWNER_REQUIRE_SIGNATURE || "").toLowerCase() === "true";
  const usedNonces = new Map(); // nonce -> when it can be forgotten

  // A signed request proves the token without sending it, and works once, within SIGNATURE_WINDOW_MS.
  function validSignature(req, expectedToken) {
    const ts = String(req.get?.("x-esteams-timestamp") || "");
    const nonce = String(req.get?.("x-esteams-nonce") || "");
    const signature = String(req.get?.("x-esteams-signature") || "");
    const now = Date.now();
    if (!/^\d{13}$/.test(ts) || !/^[a-f0-9]{32}$/.test(nonce) || Math.abs(now - Number(ts)) > SIGNATURE_WINDOW_MS) return false;
    const path = String(req.originalUrl || "").split("?")[0];
    const raw = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body || {});
    const expected = crypto.createHmac("sha256", expectedToken).update(`POST\n${path}\n${ts}\n${nonce}\n${raw}`).digest("hex");
    if (!safeEqualHex(signature, expected)) return false;
    for (const [key, until] of usedNonces) if (until < now) usedNonces.delete(key);
    if (usedNonces.has(nonce)) return false;
    usedNonces.set(nonce, now + 2 * SIGNATURE_WINDOW_MS);
    return true;
  }

  function validCredentials(req, uid, botId) {
    // Without a secret anyone could compute the token, so refuse everything.
    if (!config.ownerBridgeSecret || !SAFE_ID.test(uid) || !SAFE_ID.test(botId)) return false;
    const expected = ownerTokenFor(config, uid, botId);
    if (req.get?.("x-esteams-signature")) return validSignature(req, expected);
    return !requireSignature && safeEqualHex(String(req.body?.token || "").trim(), expected);
  }

  // Same rule as the website's own sign-in: a banned or closing account cannot act through its bot either.
  async function accountBlocked(uid) {
    const profile = await getUserProfile(uid);
    return !profile || !!profile.banned || !!profile.pendingDeletion;
  }

  // Two checks on every call: the token belongs to this exact server, and that server is linked to the account
  // owner's WhatsApp number. Pairing someone else's number to a server never gives them control of the account.
  async function auth(req, res, next) {
    const uid = String(req.body?.uid || "").trim();
    const botId = String(req.body?.botId || "").trim();
    const hasProof = !!(req.body?.token || req.get?.("x-esteams-signature"));
    if (!uid || !hasProof || !botId) return res.status(401).json({ error: "Redeploy this server from the website to use server commands." });
    if (!validCredentials(req, uid, botId)) return res.status(401).json({ error: "Invalid credentials." });
    if (req.params?.id !== undefined && !SAFE_ID.test(String(req.params.id))) return res.status(404).json({ error: "Server not found." });
    try {
      if (await accountBlocked(uid)) return res.status(403).json({ error: "This account cannot manage servers." });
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

  // The account plan only, for features gated by it (e.g. ".waban"). No server id is involved.
  app.post("/api/internal/bot-owner/account", auth, write, async (req, res) => {
    try {
      const ctx = await ownerContext(req.ownerUid);
      res.json({ plan: ctx.isAdmin ? "admin" : ctx.entitlements.isBusiness ? "business" : ctx.entitlements.isPremium ? "premium" : "free" });
    } catch (err) { res.status(500).json({ error: safeMessage(err, "Could not check the account.") }); }
  });

  // Minimal, WhatsApp-friendly shape -- no internal Heroku app names or deployment ids go anywhere near a chat.
  const forChat = (bot) => ({
    id: bot.id, name: bot.serverNo && bot.name && bot.name !== `Server ${bot.serverNo}` ? `${bot.name} (Server ${bot.serverNo})` : bot.name || bot.phoneNumber || bot.id, status: bot.status, mode: bot.mode,
    planLabel: bot.planLabel, phoneNumber: bot.phoneNumber || null,
    pairingCode: bot.pairingCode || null, pairingCodeAt: bot.pairingCodeAt || null, lastError: bot.lastError || null,
  });
  const creating = new Map(); // uid -> time of the last create, so a double tap cannot buy two servers

  app.post("/api/internal/bot-owner/servers", auth, write, async (req, res) => {
    try {
      const { planQuery } = await ownerContext(req.ownerUid);
      const data = await botServiceFetch(`/internal/bots?${new URLSearchParams({ uid: req.ownerUid, ...planQuery })}`);
      res.json({ servers: (data.bots || data.servers || []).map(forChat) });
    } catch (err) { res.status(err.status || 500).json({ error: "Could not load your servers." }); }
  });

  app.post("/api/internal/bot-owner/plans", auth, write, async (req, res) => {
    try {
      const { entitlements } = await ownerContext(req.ownerUid);
      res.json({ plans: publicServerCatalog(entitlements).filter((p) => p.available && p.automated) });
    } catch { res.status(500).json({ error: "Could not load the plan list." }); }
  });

  app.post("/api/internal/bot-owner/servers/create", auth, write, async (req, res) => {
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

  app.post("/api/internal/bot-owner/servers/:id/pair", auth, write, async (req, res) => {
    try {
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/status?${new URLSearchParams({ uid: req.ownerUid })}`);
      res.json(forChat(data));
    } catch (err) { res.status(err.status || 500).json({ error: "Could not reach that server." }); }
  });

  // Triggered when the owner taps UPDATE BOT. Reuses the exact same redeploy call the website's own "Redeploy"
  // button already uses (bots.deployToServer / POST /internal/bots/:id/deploy): same env vars, same session
  // handling, same everything -- this never re-implements redeploy, only triggers the proven path.
  app.post("/api/internal/bot-owner/servers/:id/update-check", auth, write, async (req, res) => {
    try {
      res.json(await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/update-check?${new URLSearchParams({ uid: req.ownerUid })}`));
    } catch (err) { res.status(err.status || 500).json({ error: safeMessage(err, "Could not check for an update.") }); }
  });

  app.post("/api/internal/bot-owner/servers/:id/update", auth, write, async (req, res) => {
    try {
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/update`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid }) });
      res.json({ ok: true, ...data });
    } catch (err) {
      if (err && Number.isInteger(err.status)) return res.status(err.status).json({ error: err.message });
      res.status(500).json({ error: "The update could not be completed. Nothing was changed." });
    }
  });

  // .pair <number> on an empty server: puts the bot on it, exactly like the website's Deployment step.
  app.post("/api/internal/bot-owner/servers/:id/deploy", auth, write, async (req, res) => {
    try {
      const { isAdmin } = await ownerContext(req.ownerUid);
      const data = await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/deploy`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid, phoneNumber: String(req.body?.phoneNumber || ""), isAdmin }) });
      res.json({ ok: true, ...data });
    } catch (err) { res.status(err.status || 500).json({ error: safeMessage(err, "Could not deploy on that server.") }); }
  });

  app.post("/api/internal/bot-owner/servers/:id/rename", auth, write, async (req, res) => {
    try {
      await botServiceFetch(`/internal/bots/${encodeURIComponent(req.params.id)}/settings`, { method: "POST", body: JSON.stringify({ uid: req.ownerUid, config: { SERVER_NAME: String(req.body?.name || "") } }) });
      res.json({ ok: true });
    } catch (err) { res.status(err.status || 500).json({ error: safeMessage(err, "Could not rename the server.") }); }
  });

  // A server reporting its own settings. Its token is enough: it can only read and write this one server's switches.
  async function stateAuth(req, res, next) {
    const uid = String(req.body?.uid || "");
    const botId = String(req.body?.botId || "");
    if (!validCredentials(req, uid, botId)) return res.status(401).json({ error: "Invalid credentials." });
    try {
      if (await accountBlocked(uid)) return res.status(403).json({ error: "This account cannot manage servers." });
    } catch { return res.status(503).json({ error: "Ownership could not be checked. Try again shortly." }); }
    req.ownerUid = uid;
    next();
  }

  app.post("/api/internal/bot-owner/state", stateAuth, write, async (req, res) => {
    const { uid, botId, config: state } = req.body || {};
    try { res.json(await botServiceFetch(`/internal/bots/${encodeURIComponent(botId)}/state`, { method: "POST", body: JSON.stringify({ uid, config: state }) })); }
    catch (err) { res.status(err.status || 500).json({ error: "Could not sync settings." }); }
  });

  const ACTIONS = new Set(["start", "stop", "restart", "delete"]);
  app.post("/api/internal/bot-owner/servers/:id/:action", auth, write, async (req, res) => {
    const action = String(req.params.action || "");
    if (!ACTIONS.has(action)) return res.status(404).json({ error: "Unknown action." });
    try {
      const path = action === "delete" ? `/internal/bots/${encodeURIComponent(req.params.id)}` : `/internal/bots/${encodeURIComponent(req.params.id)}/${action}`;
      const data = await botServiceFetch(`${path}?${new URLSearchParams({ uid: req.ownerUid })}`, action === "delete" ? { method: "DELETE" } : { method: "POST", body: JSON.stringify({ uid: req.ownerUid }) });
      res.json({ ok: true, ...data });
    } catch (err) { res.status(err.status || 500).json({ error: safeMessage(err, "That action could not be completed.") }); }
  });
}
