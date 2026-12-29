// Signup codes: an expired or locked code can be replaced, and a failed delivery does not start the resend cooldown.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../services/auth.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const take = (name) => source.match(new RegExp(`^(async )?function ${name}\\([\\s\\S]*?\\n}\\n`, "m"))[0];

function load() {
  const docs = new Map(), sent = [];
  const mail = { fail: false };
  const ref = (path) => ({ path, get: async () => snap(path), set: async (v) => docs.set(path, { ...v }), delete: async () => docs.delete(path) });
  const snap = (path) => ({ exists: docs.has(path), data: () => docs.get(path) });
  const db = {
    collection: (c) => ({ doc: (id) => ref(`${c}/${id}`) }),
    runTransaction: async (fn) => fn({ get: async (r) => snap(r.path), set: (r, v) => docs.set(r.path, { ...v }), update: (r, v) => docs.set(r.path, { ...docs.get(r.path), ...v }), delete: (r) => docs.delete(r.path) }),
  };
  const send = async (email, code) => { if (mail.fail) throw new Error("smtp"); sent.push(code); };
  let next = 100000;
  const names = ["otpDigest", "otpCooldownId", "reserveOtpCooldown", "deliverOtp", "issuePendingSignup", "resendPendingSignupCode", "checkPendingSignupCode"];
  const api = new Function("db", "crypto", "process", "generateCode", "sendVerificationCode", "CODE_TTL_MS", "CODE_RESEND_COOLDOWN_MS", "CODE_MAX_ATTEMPTS",
    `${names.map(take).join("\n")}\nreturn { ${names.join(", ")} };`)(db, crypto, { env: { OTP_HASH_SECRET: "test" } }, () => String(++next), send, 300000, 60000, 5);
  const skipCooldown = () => { for (const key of docs.keys()) if (key.startsWith("verification_code_cooldowns/")) docs.delete(key); };
  return { ...api, docs, sent, mail, skipCooldown };
}

const signup = { firstName: "A", lastName: "B", email: "a@gmail.com", username: "ab", password: "secret1" };

test("after five wrong codes the old code is dead and a resent one works", async () => {
  const t = load();
  await t.issuePendingSignup(signup);
  for (let i = 0; i < 5; i++) await t.checkPendingSignupCode(signup.email, "000000");
  assert.equal((await t.checkPendingSignupCode(signup.email, t.sent[0])).reason, "locked");
  t.skipCooldown();
  await t.resendPendingSignupCode(signup.email);
  assert.equal((await t.checkPendingSignupCode(signup.email, t.sent[1])).ok, true);
});

test("an expired code can be replaced", async () => {
  const t = load();
  await t.issuePendingSignup(signup);
  t.docs.get("pending_signups/a@gmail.com").expiresAt = 1;
  assert.equal((await t.checkPendingSignupCode(signup.email, t.sent[0])).reason, "expired");
  t.skipCooldown();
  await t.resendPendingSignupCode(signup.email);
  assert.equal(t.sent.length, 2);
  assert.equal((await t.checkPendingSignupCode(signup.email, t.sent[1])).ok, true);
});

test("the cooldown holds after a delivery, with a clear message, but not after a failed one", async () => {
  const t = load();
  t.mail.fail = true;
  await assert.rejects(t.issuePendingSignup(signup), /smtp/);
  t.mail.fail = false;
  await t.resendPendingSignupCode(signup.email);
  await assert.rejects(t.resendPendingSignupCode(signup.email), (e) => e.status === 429 && /try again in \d+s/.test(e.userFacing));
});
