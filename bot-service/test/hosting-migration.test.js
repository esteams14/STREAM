import test from "node:test";
import assert from "node:assert/strict";
import { BotOrchestrator } from "../bots.js";
import { HerokuError } from "../heroku-api.js";

test("hosting migration keeps live apps and queues missing ones without touching server identity", async () => {
  const bots = [
    { id: "keep", uid: "u1", appName: "esbot-keep", phoneNumber: "2348000000001", status: "connected", phase: "running" },
    { id: "gone", uid: "u2", appName: "esbot-gone", phoneNumber: "2348000000002", status: "connected", phase: "running" },
    { id: "stopped", uid: "u3", appName: "esbot-stopped", phoneNumber: "2348000000003", status: "stopped", phase: "stopped" },
    { id: "empty", uid: "u4", appName: null, phoneNumber: null, status: "unassigned", phase: "empty" },
  ];
  const updates = [];
  const heroku = {
    usable: true,
    getApp: async (name) => {
      if (name === "esbot-keep") return { name };
      throw new HerokuError("not found", { status: 404, code: "not_found" });
    },
  };
  const store = {
    listAll: async () => bots,
    update: async (id, patch) => updates.push({ id, patch }),
    audit: async () => {},
  };
  const orchestrator = new BotOrchestrator({ config: {}, store, heroku, sourceStore: {}, now: () => 1000 });
  orchestrator.kick = () => {};

  const result = await orchestrator.migrateHosting({ actor: "admin@example.com" });

  assert.deepEqual(
    { checked: result.checked, kept: result.kept, reset: result.reset, queued: result.queued, stopped: result.stopped, empty: result.empty, errors: result.errors },
    { checked: 4, kept: 1, reset: 2, queued: 1, stopped: 1, empty: 1, errors: 0 },
  );
  assert.equal(updates.length, 2);
  const gone = updates.find((u) => u.id === "gone").patch;
  assert.equal(gone.appName, null);
  assert.equal(gone.appId, null);
  assert.equal(gone.appUrl, null);
  assert.equal(gone.status, "downloading");
  assert.equal(gone.phase, "prepare");
  assert.equal(gone.stoppedByUser, false);
  assert.ok(!("phoneNumber" in gone) && !("uid" in gone) && !("planTier" in gone));

  const stopped = updates.find((u) => u.id === "stopped").patch;
  assert.equal(stopped.appName, null);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.phase, "stopped");
});

test("hosting migration dry run reports changes without writing", async () => {
  const updates = [];
  const heroku = { usable: true, getApp: async () => { throw new HerokuError("not found", { status: 404, code: "not_found" }); } };
  const store = {
    listAll: async () => [{ id: "gone", uid: "u1", appName: "esbot-gone", phoneNumber: "2348000000002", status: "connected", phase: "running" }],
    update: async (id, patch) => updates.push({ id, patch }),
    audit: async () => {},
  };
  const orchestrator = new BotOrchestrator({ config: {}, store, heroku, sourceStore: {}, now: () => 1000 });
  orchestrator.kick = () => {};
  const result = await orchestrator.migrateHosting({ dryRun: true });
  assert.equal(result.reset, 1);
  assert.equal(result.queued, 1);
  assert.equal(updates.length, 0);
});
