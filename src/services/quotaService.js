import { pool } from "../config/db.js";
import { getTables } from "../config/appTables.js";

export const FREE_MONTHLY_LIMIT = 3;
export const PRO_DAILY_LIMIT = 24;

export function getTodayKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

export function getMonthKey(date = new Date()) {
  return date.toISOString().slice(0, 7); // YYYY-MM
}

export function computeUserQuota(u, now = new Date()) {
  const isPro =
    u?.plan === "pro" && (!u.pro_expires_at || new Date(u.pro_expires_at) > now);

  const todayKey = getTodayKey(now);
  const monthKey = getMonthKey(now);

  const dailyScansUsed =
    isPro && u?.daily_scans_date === todayKey ? Number(u.daily_scans_used || 0) : 0;

  // Monthly reset: if stored month matches current YYYY-MM, use monthly_free_used; else 0
  const monthlyFreeUsed =
    !isPro && u?.monthly_free_month === monthKey ? Number(u.monthly_free_used || 0) : 0;

  const limit = isPro ? PRO_DAILY_LIMIT : FREE_MONTHLY_LIMIT;
  const used = isPro ? dailyScansUsed : monthlyFreeUsed;
  const remaining = Math.max(0, limit - used);

  return {
    isPro,
    plan: isPro ? "pro" : "free",
    limit,
    used,
    remaining,
    dailyScansUsed,
    dailyScansLimit: PRO_DAILY_LIMIT,
    dailyScansRemaining: Math.max(0, PRO_DAILY_LIMIT - dailyScansUsed),
    freeMonthlyUsed: monthlyFreeUsed,
    freeMonthlyLimit: FREE_MONTHLY_LIMIT,
    freeMonthlyRemaining: Math.max(0, FREE_MONTHLY_LIMIT - monthlyFreeUsed),
    monthKey,
    todayKey,
  };
}

export async function checkUserQuota(userId, scope = "resumeai") {
  const { users } = getTables(scope);
  const [rows] = await pool.query(
    `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month,
            pro_expires_at, daily_scans_used, daily_scans_date, created_at
     FROM \`${users}\` WHERE id = ?`,
    [userId]
  );

  if (rows.length === 0) {
    return null;
  }

  const userRow = rows[0];
  const quota = computeUserQuota(userRow);
  return { userRow, quota };
}

export async function consumeUserQuota(userId, userRow, scope = "resumeai") {
  const { users } = getTables(scope);
  const quota = computeUserQuota(userRow);

  if (quota.isPro) {
    if (userRow.daily_scans_date === quota.todayKey) {
      await pool.query(
        `UPDATE \`${users}\` SET daily_scans_used = daily_scans_used + 1 WHERE id = ?`,
        [userId]
      );
    } else {
      await pool.query(
        `UPDATE \`${users}\` SET daily_scans_used = 1, daily_scans_date = ? WHERE id = ?`,
        [quota.todayKey, userId]
      );
    }
    const nextUsed = quota.dailyScansUsed + 1;
    return {
      ...quota,
      used: nextUsed,
      remaining: Math.max(0, PRO_DAILY_LIMIT - nextUsed),
      dailyScansUsed: nextUsed,
      dailyScansRemaining: Math.max(0, PRO_DAILY_LIMIT - nextUsed),
    };
  }

  if (userRow.monthly_free_month === quota.monthKey) {
    await pool.query(
      `UPDATE \`${users}\`
       SET monthly_free_used = monthly_free_used + 1,
           scans_used = COALESCE(scans_used, 0) + 1
       WHERE id = ?`,
      [userId]
    );
  } else {
    await pool.query(
      `UPDATE \`${users}\`
       SET monthly_free_used = 1,
           monthly_free_month = ?,
           scans_used = COALESCE(scans_used, 0) + 1
       WHERE id = ?`,
      [quota.monthKey, userId]
    );
  }

  const nextUsed = quota.freeMonthlyUsed + 1;
  return {
    ...quota,
    used: nextUsed,
    remaining: Math.max(0, FREE_MONTHLY_LIMIT - nextUsed),
    freeMonthlyUsed: nextUsed,
    freeMonthlyRemaining: Math.max(0, FREE_MONTHLY_LIMIT - nextUsed),
  };
}
