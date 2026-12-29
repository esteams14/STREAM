// OTP Lock: a server-side list of WhatsApp numbers that ES Teams refuses to pair or link for anyone but their owner.
// Nothing here ever contacts WhatsApp or requests a code. Every read is a single get or a bounded query: no listeners.

export const MAX_USER_ENTRIES = 5;
const DEDUPE_MS = 10 * 60 * 1000;
export const NEUTRAL_BLOCK = "This number cannot be paired right now.";
export const NEUTRAL_ADD = "This number could not be added to your protection list.";

export function normalizeNumber(value) {
  const raw = String(value ?? "").trim();
  if (!/^\+?[\d\s().-]+$/.test(raw)) return "";
  let n = raw.replace(/\D/g, "").replace(/^00/, "");
  n = n.replace(/^2340(?=\d{10}$)/, "234"); // +234 0901... is a common way to type a Nigerian number
  return /^[1-9]\d{9,14}$/.test(n) ? n : "";
}

const fail = (status, message) => Object.assign(new Error(message), { status });

export function createOtpLock({ db, getAdminUid, getUserProfile, addNotificationOnce, sendPushToUid, listServers, log = console }) {
  const adminNumbers = () => db.collection("otpAdminNumbers");
  const userNumbers = () => db.collection("otpUserNumbers"); // doc id = number, so one entry per number
  const events = () => db.collection("otpEvents");
  const audit = (actor, action, number) => db.collection("otpAudit").add({ actor, action, number, at: Date.now() });
  const need = (value) => { const n = normalizeNumber(value); if (!n) throw fail(400, "Enter the number with its country code, e.g. 2348012345678."); return n; };
  const serversOf = async (uid) => (uid ? await listServers(uid).catch(() => []) : []);


  async function record(number, adminRef, userRef, actor) {
    const profile = actor.uid ? await getUserProfile(actor.uid).catch(() => null) : null;
    const server = actor.botId ? (await serversOf(actor.ownerUid || actor.uid)).find((s) => s.id === actor.botId) : null;
    const at = Date.now();
    const event = {
      target: number, uid: actor.uid || null, username: profile?.username || "Not linked to an account",
      userNumber: actor.sender || server?.phoneNumber || "", serverId: actor.botId || "", serverName: server?.name || (actor.botId ? "Unknown server" : "Website"),
      action: actor.action, result: "BLOCKED", adminTarget: !!adminRef, at,
    };
    const ref = events().doc();
    const stats = db.collection("otpMeta").doc("stats");
    await db.runTransaction(async (tx) => {
      const [a, u, s] = [adminRef ? await tx.get(adminRef) : null, userRef ? await tx.get(userRef) : null, adminRef ? await tx.get(stats) : null];
      tx.set(ref, event);
      if (a?.exists) {
        tx.update(adminRef, { blockedCount: (a.data().blockedCount || 0) + 1, lastAttemptAt: at });
        const prior = s?.data() || {};
        const who = actor.uid || event.userNumber || "unknown";
        tx.set(stats, { total: (prior.total || 0) + 1, users: [...new Set([...(prior.users || []), who])].slice(-1000), lastAt: at, lastTarget: number });
      }
      if (u?.exists) tx.update(userRef, { lastEvent: { action: event.action, at } });
    });
    if (adminRef) await alert(ref.id, event).catch((err) => log.error("OTP alert failed:", err.message));
  }

  async function alert(eventId, e) {
    const adminUid = await getAdminUid();
    if (!adminUid) return;
    const key = `otp:${e.uid || e.userNumber}:${e.target}:${e.action}:${Math.floor(e.at / DEDUPE_MS)}`;
    const link = `/admin?otpEvent=${encodeURIComponent(eventId)}#otpLockCard`;
    const message = `OTP SECURITY ALERT\nSomeone attempted to target one of your protected numbers.\nUser: ${e.username}\nWhatsApp: ${e.userNumber || "unknown"}\nServer: ${e.serverName}\nTarget: ${e.target}\nTime: ${new Date(e.at).toISOString()}\nOTP ATTEMPT BLOCKED`;
    if (await addNotificationOnce(adminUid, key, "otp_security", message, { link, eventId })) {
      await sendPushToUid(adminUid, { title: "OTP SECURITY ALERT", body: `Blocked attempt on ${e.target} by ${e.username}`, url: link, tag: `otp-${eventId}` }).catch(() => {});
    }
  }

  // Returns true when the operation must be refused. Records the attempt first.
  async function check(value, actor) {
    const number = normalizeNumber(value);
    if (!number) return false; // not a number we could pair; the bot service rejects it itself
    const adminRef = adminNumbers().doc(number), userRef = userNumbers().doc(number);
    const [a, u] = await Promise.all([adminRef.get(), userRef.get()]);
    const byAdmin = a.exists && a.data().active && !actor.isAdmin;
    const byUser = u.exists && u.data().active && u.data().uid !== actor.uid && !actor.isAdmin;
    if (!byAdmin && !byUser) return false;
    // A failure to log must never turn a block into an allow.
    await record(number, byAdmin ? adminRef : null, u.exists && u.data().uid !== actor.uid ? userRef : null, actor).catch((err) => log.error("OTP event not saved:", err.message));
    return true;
  }

  // For routes that hand a number to the bot service, or restart a server that may ask for a new code.
  async function guard({ uid, number, botId, action, sender, isAdmin }) {
    let target = number;
    if (!target && botId) {
      const server = (await listServers(uid)).find((s) => s.id === botId);
      if (!server || server.status === "connected") return;
      target = server.phoneNumber;
    }
    if (target && (await check(target, { uid, botId, action, sender, isAdmin }))) throw fail(403, NEUTRAL_BLOCK);
  }

  const view = (d) => ({ ...d.data(), id: d.id });
  const owned = async (uid) => (await userNumbers().where("uid", "==", uid).get()).docs.map(view).sort((a, b) => a.createdAt - b.createdAt);

  const user = {
    list: owned,
    async add(uid, value, actor) {
      const number = need(value);
      const ref = userNumbers().doc(number);
      const a = await adminNumbers().doc(number).get();
      if (a.exists) { if (!actor.isAdmin) await check(number, { ...actor, action: ".otplock register" }); throw fail(409, NEUTRAL_ADD); }
      const existing = await ref.get();
      if (existing.exists && existing.data().uid === uid) throw fail(409, "That number is already in your list.");
      if (existing.exists) { await check(number, { ...actor, action: ".otplock register" }); throw fail(409, NEUTRAL_ADD); }
      if ((await owned(uid)).length >= MAX_USER_ENTRIES) throw fail(409, `You can protect up to ${MAX_USER_ENTRIES} numbers.`);
      await ref.create({ number, uid, active: true, createdAt: Date.now(), lastEvent: null }).catch(() => { throw fail(409, NEUTRAL_ADD); });
      await audit(uid, "user-add", number);
    },
    async toggle(uid, value, active) {
      const number = need(value), ref = userNumbers().doc(number), doc = await ref.get();
      if (!doc.exists || doc.data().uid !== uid) throw fail(404, "That number is not in your list.");
      await ref.update({ active: !!active });
      await audit(uid, active ? "user-on" : "user-off", number);
    },
  };

  const admin = {
    async overview() {
      const [numbers, mine, recent, stats] = await Promise.all([
        adminNumbers().get(), userNumbers().limit(100).get(), events().orderBy("at", "desc").limit(50).get(), db.collection("otpMeta").doc("stats").get(),
      ]);
      const s = stats.data() || {};
      return {
        numbers: numbers.docs.map(view).sort((a, b) => b.createdAt - a.createdAt), userNumbers: mine.docs.map(view), events: recent.docs.map(view),
        stats: { total: s.total || 0, users: (s.users || []).length, lastAt: s.lastAt || null, lastTarget: s.lastTarget || "" },
      };
    },
    async event(id) {
      const doc = await events().doc(String(id).replace(/[^\w-]/g, "") || "_").get();
      if (!doc.exists) throw fail(404, "Event not found.");
      return view(doc);
    },
    async history(value) {
      const snap = await events().where("target", "==", need(value)).limit(200).get();
      return snap.docs.map(view).sort((a, b) => b.at - a.at);
    },
    async add(actor, value) {
      const number = need(value);
      await adminNumbers().doc(number).create({ number, active: true, createdAt: Date.now(), blockedCount: 0, lastAttemptAt: null })
        .catch(async (err) => { if ((await adminNumbers().doc(number).get()).exists) throw fail(409, "That number is already protected."); throw err; });
      await audit(actor, "admin-add", number);
    },
    async toggle(actor, value, active) {
      const number = need(value), ref = adminNumbers().doc(number);
      if (!(await ref.get()).exists) throw fail(404, "Number not found.");
      await ref.update({ active: !!active });
      await audit(actor, active ? "admin-on" : "admin-off", number);
    },
    async remove(actor, value) {
      const number = need(value);
      await adminNumbers().doc(number).delete();
      await audit(actor, "admin-remove", number);
    },
    async removeUserEntry(actor, value) {
      const number = need(value);
      await userNumbers().doc(number).delete();
      await audit(actor, "admin-remove-user-entry", number);
    },
  };

  return { check, guard, user, admin };
}
