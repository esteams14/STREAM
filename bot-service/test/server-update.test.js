import test from "node:test";
import assert from "node:assert/strict";
import { BotOrchestrator } from "../bots.js";

const SHA = "a".repeat(40);
function setup(bot, { reply } = {}) {
  const sent = [];
  const clock = { t: 1_000_000 };
  const orch = new BotOrchestrator({
    config: { bridgeSecret: "s", internalApiKey: "s", commandBridge: true },
    store: { get: async () => bot, update: async (id, p) => Object.assign(bot, p), audit: async () => {} },
    heroku: { usable: true },
    sourceStore: { refresh: async () => ({ id: "v", versionNo: 2, sha256: SHA }) },
    fetchImpl: async (url, options) => { sent.push(JSON.parse(options.body)); return new Response(JSON.stringify(reply || { ok: true, features: { owner: [] } }), { headers: { "content-type": "application/json" } }); },
    now: () => clock.t, log: { log() {}, warn() {}, error() {} },
  });
  orch.kick = () => {};
  return { orch, sent, clock };
}
const running = (extra = {}) => ({ id: "b1", uid: "u1", phoneNumber: "234", phase: "running", status: "connected", sourceSha: `github-${SHA.slice(0, 12)}`, appName: "app", appUrl: "https://app.example", ...extra });

test("an up to date server is not rebuilt", async () => {
  const bot = running();
  assert.equal((await setup(bot).orch.updateBot("u1", "b1")).upToDate, true);
  assert.equal(bot.phase, "running");
});

test("an outdated server is redeployed once, then rate limited", async () => {
  const bot = running({ sourceSha: "github-000000000000" });
  const { orch } = setup(bot);
  assert.equal((await orch.updateBot("u1", "b1")).ok, true);
  assert.equal(bot.phase, "prepare");
  assert.equal(bot.appName, "app");
  assert.equal((await orch.updateBot("u1", "b1")).alreadyDeploying, true);
  Object.assign(bot, { phase: "failed", lastError: "x" });
  await assert.rejects(orch.updateBot("u1", "b1"), /five minutes/);
});

test("nobody else can check, update or read settings", async () => {
  const { orch, sent } = setup(running());
  for (const call of ["updateCheck", "updateBot", "features"]) await assert.rejects(orch[call]("intruder", "b1"), /Server not found/);
  assert.equal(sent.length, 0);
});

test("live settings go to the running bot; an old bot is told to update", async () => {
  const ok = setup(running());
  await ok.orch.features("u1", "b1", { changes: [{ key: "public", value: false }] });
  assert.equal(ok.sent[0].cmd, "features_set");
  const old = setup(running(), { reply: { ok: false, error: "Unknown command: features_get" } });
  await assert.rejects(old.orch.features("u1", "b1"), /Update this server/);
});
