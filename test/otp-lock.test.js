import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createOtpLock } from "../services/otp-lock.js";
import { registerOtpLockRoutes } from "../routes/otp-lock.js";
import { ownerTokenFor } from "../bot-service/config.js";

// In-memory stand-in for Firestore (mocked, not the live database).
function fakeDb() {
  const data = new Map(); let auto = 0;
  const snap = (id, v) => ({ id, exists: v !== undefined, data: () => v && structuredClone(v) });
  const col = (name) => {
    if (!data.has(name)) data.set(name, new Map());
    const m = data.get(name);
    const query = (rows) => ({
      where: (f, _o, v) => query(rows.filter(([, d]) => d[f] === v)),
      orderBy: (f) => query([...rows].sort((a, b) => b[1][f] - a[1][f])),
      limit: (n) => query(rows.slice(0, n)),
      get: async () => ({ docs: rows.map(([id, d]) => snap(id, d)) }),
    });
    const doc = (id = `auto${++auto}`) => ({
      id, get: async () => snap(id, m.get(id)), set: async (v) => { m.set(id, v); },
      create: async (v) => { if (m.has(id)) throw new Error("exists"); m.set(id, v); },
      update: async (v) => { m.set(id, { ...m.get(id), ...v }); }, delete: async () => { m.delete(id); },
    });
    return { doc, add: async (v) => doc().set(v), ...query([]), where: (...a) => query([...m]).where(...a), orderBy: (f) => query([...m]).orderBy(f), limit: (n) => query([...m]).limit(n), get: () => query([...m]).get() };
  };
  return { data, collection: col, runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, v) => r.set(v), update: (r, v) => r.update(v) }) };
}

test("OTP lock: premium gate, ownership, silent block, admin controls", async (t) => {
  const db = fakeDb(), notes = new Map(), pushes = [];
  const config = { ownerBridgeSecret: "s" };
  const profiles = { free: { username: "free" }, pro: { username: "pro", verified: true }, pro2: { username: "pro2", verified: true }, boss: { username: "boss", admin: true } };
  const listServers = async (uid) => [{ id: `${uid}-s`, name: "Server 1", status: "connected", phoneNumber: "2347000000000" }];
  const getUserProfile = async (uid) => profiles[uid];
  const otpLock = createOtpLock({
    db, getUserProfile, listServers, getAdminUid: async () => "boss",
    addNotificationOnce: async (_u, key, type, message) => (notes.has(key) ? false : (notes.set(key, { type, message }), true)),
    sendPushToUid: async (uid) => pushes.push(uid),
  });
  await otpLock.admin.add("boss", "2348999999999");
  const app = express(); app.use(express.json());
  class Limiter { middleware() { return (q, r, n) => n(); } }
  registerOtpLockRoutes(app, {
    otpLock, db, getUserProfile, listServers, config, SimpleRateLimiter: Limiter,
    requireAuth: (req, res, next) => { req.uid = req.get("x-uid"); req.uid ? next() : res.status(401).json({}); },
    requireAdmin: (req, res, next) => (profiles[req.uid]?.admin ? next() : res.status(403).json({})),
    requireSiteOrigin: (q, r, n) => n(), isVerificationActive: (p) => !!p?.verified, isAdminEmail: () => false,
  });
  const server = app.listen(0); t.after(() => server.close());
  const call = async (path, { method = "GET", uid, body } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { "content-type": "application/json", ...(uid ? { "x-uid": uid } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  for (const uid of ["free", "pro", "pro2"]) await db.collection("botOwners").doc(uid).set({ phoneNumber: "2347000000000" });
  const bot = (uid, body) => call("/api/internal/bot-owner/otp-lock", { method: "POST", body: { uid, botId: `${uid}-s`, token: ownerTokenFor(config, uid, `${uid}-s`), isOwner: true, sender: "2347000000000", ...body } });

  assert.equal((await bot("free", { action: "add", number: "2348011111111", isPremium: true })).body.code, "premium/required");
  assert.equal((await bot("pro", { action: "add", number: "+234 0801 111 1111" })).body.entries[0].number, "2348011111111");
  assert.equal((await bot("pro", { action: "add", number: "2348011111111" })).status, 409);
  assert.equal((await bot("pro", { action: "add", number: "08011111111" })).status, 400);
  assert.equal((await bot("pro", { action: "off", number: "2348011111111" })).body.entries[0].active, false);
  assert.equal((await bot("pro", { action: "on", number: "2348011111111" })).body.entries[0].active, true);
  assert.equal((await bot("pro2", { action: "off", number: "2348011111111" })).status, 404);
  assert.equal((await bot("pro", { token: "bad" })).status, 401);
  assert.equal((await bot("pro", { isOwner: false })).body.code, "premium/required");

  const blocked = await bot("pro", { action: "add", number: "2348999999999" });
  assert.equal(blocked.status, 409);
  assert.doesNotMatch(blocked.body.error, /admin|whitelist|protected by/i);
  assert.equal((await bot("pro", {})).body.entries.length, 1);
  await bot("pro", { action: "add", number: "2348999999999" });
  assert.equal(notes.size, 1); assert.equal(pushes.length, 1);
  await assert.rejects(otpLock.guard({ uid: "pro2", number: "2348011111111", action: ".pair" }), { status: 403 });
  await otpLock.guard({ uid: "pro", number: "2348011111111", action: ".pair" });
  assert.equal((await bot("pro", {})).body.entries[0].lastEvent.action, ".pair");

  assert.equal((await call("/api/admin/otp-lock")).status, 401);
  assert.equal((await call("/api/admin/otp-lock", { uid: "pro" })).status, 403);
  assert.equal((await call("/api/admin/otp-lock/numbers", { method: "POST", uid: "pro", body: { number: "2348022222222" } })).status, 403);
  const boss = { uid: "boss" };
  assert.equal((await call("/api/admin/otp-lock/numbers", { ...boss, method: "POST", body: { number: "2348022222222" } })).status, 200);
  await assert.rejects(otpLock.guard({ uid: "pro", number: "2348022222222", action: ".pair" }), { status: 403 });
  assert.equal((await call("/api/admin/otp-lock/numbers/2348022222222", { ...boss, method: "DELETE" })).status, 200);
  await otpLock.guard({ uid: "pro", number: "2348022222222", action: ".pair" });
  const view = (await call("/api/admin/otp-lock", boss)).body;
  assert.equal(view.numbers.length, 1);
  assert.equal(view.stats.total, 3); assert.equal(view.stats.users, 1);
});
