import crypto from "crypto";
import { ownerTokenFor } from "../bot-service/config.js";
import { normalizeNumber } from "../services/otp-lock.js";

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function registerOtpLockRoutes(app, { otpLock, db, requireAuth, requireAdmin, requireSiteOrigin, SimpleRateLimiter, getUserProfile, isVerificationActive, isAdminEmail, listServers, config }) {
  const reply = (fn) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try { res.json((await fn(req)) || { ok: true }); }
    catch (err) {
      if (!err.status) console.error("OTP lock:", err);
      res.status(err.status || 500).json({ error: err.status ? err.message : "Could not complete that. Please try again.", ...(err.code ? { code: err.code } : {}) });
    }
  };
  const read = [requireAuth, requireAdmin];
  const write = [requireSiteOrigin, requireAuth, requireAdmin];
  const base = "/api/admin/otp-lock";
  app.get(base, ...read, reply(() => otpLock.admin.overview()));
  app.get(`${base}/events/:id`, ...read, reply(async (req) => ({ event: await otpLock.admin.event(req.params.id) })));
  app.get(`${base}/numbers/:number/history`, ...read, reply(async (req) => ({ events: await otpLock.admin.history(req.params.number) })));
  app.post(`${base}/numbers`, ...write, reply((req) => otpLock.admin.add(req.uid, req.body?.number)));
  app.post(`${base}/numbers/:number/toggle`, ...write, reply((req) => otpLock.admin.toggle(req.uid, req.params.number, req.body?.active === true)));
  app.delete(`${base}/numbers/:number`, ...write, reply((req) => otpLock.admin.remove(req.uid, req.params.number)));
  app.delete(`${base}/user-numbers/:number`, ...write, reply((req) => otpLock.admin.removeUserEntry(req.uid, req.params.number)));

  // Deployed bots. The token proves which account and server is calling; Premium is read from the account, never the request.
  const limiter = new SimpleRateLimiter(20, 60_000, (req) => `${req.body?.uid || req.ip}`, "Too many requests. Please try again shortly.").middleware();
  app.post("/api/internal/bot-owner/otp-lock", limiter, reply(async (req) => {
    const { uid: rawUid, token, botId: rawBot, action = "list", number, sender, isOwner } = req.body || {};
    const uid = String(rawUid || "").trim(), botId = String(rawBot || "").trim();
    if (!uid || !botId || !same(String(token || ""), ownerTokenFor(config, uid, botId))) throw Object.assign(new Error("Redeploy this server from the website to use .otplock."), { status: 401 });
    const linked = String((await db.collection("botOwners").doc(uid).get()).data()?.phoneNumber || "");
    const server = (await listServers(uid)).find((s) => s.id === botId);
    const holder = isOwner === true && !!server && (!linked || String(server.phoneNumber || "") === linked);
    const profile = holder ? await getUserProfile(uid) : null;
    const isAdmin = !!linked && holder && isAdminEmail(profile?.email);
    // Anyone who is not this account's holder is recorded under their WhatsApp number only.
    const actor = { uid: holder ? uid : null, ownerUid: uid, botId, sender: normalizeNumber(sender), isAdmin };
    if (!holder || !isVerificationActive(profile)) {
      if (action === "add") await otpLock.check(number, { ...actor, action: ".otplock register" });
      throw Object.assign(new Error("This command requires a Premium account from ES Teams TV."), { status: 403, code: "premium/required" });
    }
    if (!linked) throw Object.assign(new Error("Set your owner WhatsApp number on the website first (Deploy Bot > your server > Settings)."), { status: 403 });
    if (action === "add") await otpLock.user.add(uid, number, actor);
    else if (action === "on" || action === "off") await otpLock.user.toggle(uid, number, action === "on");
    else if (action !== "list") throw Object.assign(new Error("Unknown action."), { status: 400 });
    return { entries: (await otpLock.user.list(uid)).map(({ number: n, active, createdAt, lastEvent }) => ({ number: n, active, createdAt, lastEvent })) };
  }));
}
