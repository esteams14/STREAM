import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { ownerTokenFor } from "../bot-service/config.js";

// The coin ledger (imported by the routes) refuses to load without a signing secret.
process.env.SESSION_SECRET ||= "test-session-secret";
const { registerBotOwnerBridgeRoutes } = await import("../routes/bot-owner-bridge.js");

const config = { ownerBridgeSecret: "test-secret" };
const P = "/api/internal/bot-owner";

function setup({ profile = { email: "a@b.c" }, cfg = config } = {}) {
  const routes = new Map(), calls = [], limited = [];
  class Limiter {
    constructor(max, ms, keyFn) { this.keyFn = keyFn; }
    middleware() { return (req, res, next) => { limited.push(this.keyFn(req)); next(); }; }
  }
  registerBotOwnerBridgeRoutes({ post: (path, ...chain) => routes.set(path, chain) }, {
    db: { collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({ phoneNumber: "2348000000000" }) }) }) }) },
    botServiceFetch: async (path) => { calls.push(path); return { bots: [{ id: "bot1", phoneNumber: "2348000000000" }] }; },
    SimpleRateLimiter: Limiter, getUserProfile: async () => profile, isAdminEmail: () => false,
    isVerificationActive: () => false, isBusinessActive: () => false, config: cfg,
  });
  async function send(route, { body, headers = {}, params = {}, path = route }) {
    const req = { body, params, ip: "1.1.1.1", originalUrl: P + path, rawBody: Buffer.from(JSON.stringify(body)), get: (h) => headers[h.toLowerCase()] };
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
    for (const fn of routes.get(P + route)) {
      let advanced = false;
      await fn(req, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return out;
  }
  return { send, calls, limited };
}

const token = ownerTokenFor(config, "user1", "bot1");
const legacy = { uid: "user1", botId: "bot1", token };

function signed(path, body, { key = token, ts = Date.now() } = {}) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const signature = crypto.createHmac("sha256", key).update(`POST\n${P}${path}\n${ts}\n${nonce}\n${JSON.stringify(body)}`).digest("hex");
  return { "x-esteams-timestamp": String(ts), "x-esteams-nonce": nonce, "x-esteams-signature": signature };
}

test("old deployed bots (token in body) still work", async () => {
  assert.equal((await setup().send("/servers", { body: legacy })).status, 200);
});

test("wrong or missing credentials are rejected and use no rate limit", async () => {
  const s = setup();
  assert.equal((await s.send("/servers", { body: { ...legacy, token: "0".repeat(64) } })).status, 401);
  assert.equal((await s.send("/servers", { body: { uid: "user1", botId: "bot1" } })).status, 401);
  assert.equal((await s.send("/state", { body: { uid: "user1", botId: "bot2", token } })).status, 401);
  assert.deepEqual(s.limited, []);
  assert.deepEqual(s.calls, []);
});

test("an empty signing secret refuses everything", async () => {
  const cfg = { ownerBridgeSecret: "" };
  const s = setup({ cfg });
  const forged = { uid: "user1", botId: "bot1", token: ownerTokenFor(cfg, "user1", "bot1") };
  assert.equal((await s.send("/servers", { body: forged })).status, 401);
});

test("banned, closing and deleted accounts are refused", async () => {
  for (const profile of [{ banned: true }, { pendingDeletion: true }, null]) {
    const s = setup({ profile });
    assert.equal((await s.send("/servers", { body: legacy })).status, 403);
    assert.equal((await s.send("/state", { body: legacy })).status, 403);
    assert.deepEqual(s.calls, []);
  }
});

test("a signed request works once; replays, tampering and old requests fail", async () => {
  const s = setup();
  const body = { uid: "user1", botId: "bot1" };
  const headers = signed("/servers", body);
  assert.equal((await s.send("/servers", { body, headers })).status, 200);
  assert.equal((await s.send("/servers", { body, headers })).status, 401);
  assert.equal((await s.send("/servers", { body: { ...body, extra: 1 }, headers: signed("/servers", body) })).status, 401);
  assert.equal((await s.send("/plans", { body, headers: signed("/servers", body) })).status, 401);
  assert.equal((await s.send("/servers", { body, headers: signed("/servers", body, { ts: Date.now() - 6 * 60 * 1000 }) })).status, 401);
});

test("signature can be made compulsory", async () => {
  process.env.BOT_OWNER_REQUIRE_SIGNATURE = "true";
  try { assert.equal((await setup().send("/servers", { body: legacy })).status, 401); }
  finally { delete process.env.BOT_OWNER_REQUIRE_SIGNATURE; }
});

test("path traversal in a server id never reaches the bot service", async () => {
  const s = setup();
  const out = await s.send("/servers/:id/:action", { body: legacy, params: { id: "..", action: "start" } });
  assert.equal(out.status, 404);
  assert.deepEqual(s.calls, []);
});
