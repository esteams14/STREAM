// 25 free coins a day for the @admin account, credited by the server with nothing to claim.
export const ADMIN_USERNAME = "admin";
export const ADMIN_DAILY_GRANT = 25;

/** Safe to run at any time and on several instances: the day is checked and written in one transaction. */
export async function grantAdminDailyCoins({ db, fieldValue, appendCoinLedger, isAdminEmail, onCredited, today = new Date().toISOString().slice(0, 10), log = console }) {
  const found = await db.collection("users").where("username", "==", ADMIN_USERNAME).limit(1).get();
  if (found.empty) return { credited: false, reason: "no-account" };
  const ref = db.collection("users").doc(found.docs[0].id);
  const result = await db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    // The username alone is not enough: if it were ever freed and taken by someone else, they must not be paid.
    if (!data || data.username !== ADMIN_USERNAME || !isAdminEmail(data.email)) return { credited: false, reason: "not-admin" };
    if (data.banned || data.pendingDeletion) return { credited: false, reason: "inactive" };
    if (data.lastAdminDailyGrantDay === today) return { credited: false, reason: "already-today" };
    const ledger = appendCoinLedger(tx, ref, data, ADMIN_DAILY_GRANT, "admin_daily_grant", { day: today });
    tx.set(ref, { coinBalance: fieldValue.increment(ADMIN_DAILY_GRANT), lastAdminDailyGrantDay: today, ...ledger }, { merge: true });
    return { credited: true, uid: ref.id };
  });
  if (result.reason === "not-admin") log.warn("[admin-grant] the @admin username does not belong to an admin email; nothing credited.");
  if (result.credited) await onCredited?.(ref.id, ADMIN_DAILY_GRANT).catch((err) => log.warn("[admin-grant] follow-up failed:", err.message));
  return result;
}
