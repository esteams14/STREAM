import test from "node:test";
import assert from "node:assert/strict";
import { parseEnv } from "../env-file.js";
import { BotOrchestrator } from "../bots.js";
import { HerokuError } from "../heroku-api.js";

test("env parser accepts comments, export, quotes and inline comments", () => {
  const vars = parseEnv([
    "# comment",
    "PLAIN=value",
    "export EXPORTED=yes",
    "QUOTED=\"a # b\"",
    "SINGLE='literal $value'",
    "TRAILING=value # comment",
    "EMPTY=",
    "PLAIN=last",
  ].join("\n"));
  assert.deepEqual(vars, {
    PLAIN: "last", EXPORTED: "yes", QUOTED: "a # b", SINGLE: "literal $value", TRAILING: "value", EMPTY: "",
  });
});

test("env parser rejects invalid names and unclosed quotes", () => {
  assert.throws(() => parseEnv("BAD-NAME=1"), /not a valid variable name/);
  assert.throws(() => parseEnv("BAD=\"open"), /not closed/);
  assert.throws(() => parseEnv("__proto__=x"), /not a valid variable name/);
});

test("env importer sends parsed values to Heroku and audits names only", async () => {
  const applied = [], audits = [];
  const heroku = {
    usable: true,
    getApp: async (name) => ({ name }),
    setConfigVars: async (name, vars) => applied.push({ name, vars }),
  };
  const store = { audit: async (row) => audits.push(row) };
  const orchestrator = new BotOrchestrator({ config: {}, store, heroku, sourceStore: {}, now: () => 1000 });
  const result = await orchestrator.applyEnv("my-app", "A=1\nB=\"two words\"", { actor: "admin@example.com" });
  assert.deepEqual(result, { appName: "my-app", count: 2, keys: ["A", "B"] });
  assert.deepEqual(applied, [{ name: "my-app", vars: { A: "1", B: "two words" } }]);
  assert.deepEqual(audits[0].detail, { keys: ["A", "B"] });
});

test("env importer rejects a missing app or empty file", async () => {
  const heroku = { usable: true, getApp: async () => { throw new HerokuError("not found", { status: 404, code: "not_found" }); } };
  const orchestrator = new BotOrchestrator({ config: {}, store: { audit: async () => {} }, heroku, sourceStore: {}, now: () => 1000 });
  await assert.rejects(orchestrator.applyEnv("my-app", "A=1"), /not found in this account/);
  await assert.rejects(orchestrator.applyEnv("my-app", "  "), /empty/);
  await assert.rejects(orchestrator.applyEnv("not a name", "A=1"), /valid Heroku app name/);
});
