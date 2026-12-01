import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import { pool } from "../config/db.js";
import { getTables, normalizeAppScope } from "../config/appTables.js";
import { computeUserQuota } from "../services/quotaService.js";

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const JWT_SECRET = process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026";

function signAppToken(user, scope) {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      name: user.name,
      app: normalizeAppScope(scope),
    },
    JWT_SECRET,
    { expiresIn: "24h" }
  );
}

/**
 * Formats user object with monthly free quota (3/month) and daily Pro quota (24/day)
 */
export const formatUserWithQuota = (u, activeSubscription = null) => {
  const q = computeUserQuota(u);

  return {
    id: u.id,
    email: u.email,
    name: u.name,
    avatarUrl: u.avatarUrl || u.avatar_url,
    plan: q.plan,
    isPro: q.isPro,
    scansUsed: q.used,
    scansLimit: q.limit,
    scansRemaining: q.remaining,
    dailyScansUsed: q.dailyScansUsed,
    dailyScansLimit: q.dailyScansLimit,
    dailyScansRemaining: q.dailyScansRemaining,
    freeSessionsUsed: q.freeMonthlyUsed,
    freeSessionsLimit: q.isPro ? 999 : q.freeMonthlyLimit,
    freeMonthlyRemaining: q.freeMonthlyRemaining,
    proExpiresAt: u.pro_expires_at || (activeSubscription ? activeSubscription.currentPeriodEnd : null),
    createdAt: u.created_at,
    subscription: activeSubscription,
  };
};

export const googleLogin = async (req, res) => {
  try {
    const { credential, userInfo } = req.body;

    let googleUser = null;

    if (credential) {
      try {
        // Cryptographically verify Google ID Token
        const ticket = await client.verifyIdToken({
          idToken: credential,
          audience: process.env.GOOGLE_CLIENT_ID,
        });
        const payload = ticket.getPayload();
        googleUser = {
          googleId: payload.sub,
          email: payload.email,
          name: payload.name,
          avatarUrl: payload.picture,
        };
      } catch (verifyErr) {
        console.warn("Google token verify failed with standard client (checking direct payload):", verifyErr.message);
        // Fallback: decode directly if GOOGLE_CLIENT_ID not yet set in backend env
        const decoded = jwt.decode(credential);
        if (decoded && decoded.sub && decoded.email) {
          googleUser = {
            googleId: decoded.sub,
            email: decoded.email,
            name: decoded.name || decoded.email.split("@")[0],
            avatarUrl: decoded.picture || null,
          };
        } else {
          throw new Error("Invalid Google authentication credential.");
        }
      }
    } else if (userInfo && userInfo.email) {
      // Direct SSO payload fallback
      googleUser = {
        googleId: userInfo.id || `google-${Date.now()}`,
        email: userInfo.email,
        name: userInfo.name || userInfo.email.split("@")[0],
        avatarUrl: userInfo.picture || null,
      };
    } else {
      return res.status(400).json({ error: "Missing Google authentication credential." });
    }

    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const userId = crypto.randomUUID();

    // Upsert into app-isolated users table
    try {
      await pool.query(
        `INSERT INTO \`${tables.users}\` (id, google_id, email, name, avatar_url)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE 
           name = VALUES(name),
           avatar_url = VALUES(avatar_url),
           last_login_at = CURRENT_TIMESTAMP`,
        [userId, googleUser.googleId, googleUser.email, googleUser.name, googleUser.avatarUrl]
      );
    } catch (dbErr) {
      console.warn("[MySQL] User upsert warning (continuing session):", dbErr.message);
    }

    // Fetch confirmed user from DB
    let activeUser = {
      id: userId,
      email: googleUser.email,
      name: googleUser.name,
      avatarUrl: googleUser.avatarUrl,
    };

    try {
      const [rows] = await pool.query(
        `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date FROM \`${tables.users}\` WHERE email = ?`,
        [googleUser.email]
      );
      if (rows.length > 0) {
        activeUser = rows[0];
      }
    } catch (e) {
      // Fallback to activeUser
    }

    // Sign Application JWT session token (valid strictly for 24 hours, scoped to app)
    const token = signAppToken(activeUser, scope);

    return res.status(200).json({
      success: true,
      message: "Successfully authenticated with Google SSO",
      token,
      user: formatUserWithQuota(activeUser),
    });
  } catch (error) {
    console.error("Google Auth Error:", error);
    return res.status(500).json({
      error: "Authentication failed",
      details: error.message,
    });
  }
};

export const getMe = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const userId = req.user.id;
    const [rows] = await pool.query(
      `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at, last_login_at FROM \`${tables.users}\` WHERE id = ?`,
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "User profile not found." });
    }

    const u = rows[0];

    // Check latest subscription from app-isolated subscriptions table
    let activeSubscription = null;
    try {
      const [subRows] = await pool.query(
        `SELECT * FROM \`${tables.subscriptions}\` WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
        [userId]
      );
      if (subRows.length > 0) {
        const sub = subRows[0];
        const now = new Date();
        const expiryDate = new Date(sub.current_period_end);
        const isExpired = expiryDate < now;

        if (isExpired && sub.status === "active") {
          await pool.query(`UPDATE \`${tables.subscriptions}\` SET status = 'expired' WHERE id = ?`, [sub.id]);
          await pool.query(`UPDATE \`${tables.users}\` SET plan = 'free' WHERE id = ?`, [userId]);
          sub.status = "expired";
          u.plan = "free";
        }

        const daysRemaining = Math.max(0, Math.ceil((expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));

        activeSubscription = {
          id: sub.id,
          plan: sub.plan,
          billingCycle: sub.billing_cycle,
          status: sub.status,
          amount: sub.amount,
          currency: sub.currency,
          currentPeriodStart: sub.current_period_start,
          currentPeriodEnd: sub.current_period_end,
          daysRemaining,
          isExpired,
          cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
        };
      }
    } catch (subErr) {
      console.warn("Could not fetch subscription in getMe:", subErr.message);
    }

    return res.status(200).json({
      user: formatUserWithQuota(u, activeSubscription),
    });
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch user profile", details: error.message });
  }
};

export const upgradePlan = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const userId = req.user.id;
    const { plan = "pro" } = req.body;

    await pool.query(
      `UPDATE \`${tables.users}\`
       SET plan = ?, pro_expires_at = DATE_ADD(NOW(), INTERVAL 30 DAY) 
       WHERE id = ?`,
      [plan, userId]
    );

    // Also record in app-isolated subscriptions table
    const subscriptionId = crypto.randomUUID();
    try {
      await pool.query(
        `INSERT INTO \`${tables.subscriptions}\` (
           id, user_id, plan, billing_cycle, status, amount, currency,
           current_period_start, current_period_end
         ) VALUES (?, ?, ?, 'monthly', 'active', ?, 'USD', NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY))`,
        [
          subscriptionId,
          userId,
          scope === "prepvoice" ? "prepvoice_monthly" : "pro_monthly",
          scope === "prepvoice" ? 2242 : 1062,
        ]
      );
    } catch (subErr) {
      console.warn("Subscription record warning in upgradePlan:", subErr.message);
    }

    const [rows] = await pool.query(
      `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE id = ?`,
      [userId]
    );

    const u = rows[0];
    return res.status(200).json({
      success: true,
      message: `Successfully upgraded to ${plan.toUpperCase()}!`,
      user: formatUserWithQuota(u),
    });
  } catch (error) {
    console.error("Error upgrading plan:", error);
    return res.status(500).json({ error: "Failed to upgrade plan", details: error.message });
  }
};

export const registerEmail = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const email = String(req.body?.email || "").trim().toLowerCase();
    const nameInput = String(req.body?.name || "").trim();
    const password = String(req.body?.password || "");
    const confirmPassword = req.body?.confirmPassword;

    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "A valid email address is required." });
    }
    if (confirmPassword !== undefined && confirmPassword !== password) {
      return res.status(400).json({ error: "Passwords do not match." });
    }

    const [existing] = await pool.query(`SELECT id FROM \`${tables.users}\` WHERE email = ?`, [email]);
    if (existing.length > 0) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    const userId = crypto.randomUUID();
    const name =
      nameInput ||
      email
        .split("@")[0]
        .replace(/[._-]/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());
    const passwordHash = await bcrypt.hash(password || "PrepVoiceQuickAuth!", 10);

    await pool.query(
      `INSERT INTO \`${tables.users}\` (id, google_id, email, name, password_hash, plan, scans_used)
       VALUES (?, ?, ?, ?, ?, 'free', 0)`,
      [userId, `email_${userId}`, email, name, passwordHash]
    );

    const [rows] = await pool.query(
      `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE id = ?`,
      [userId]
    );
    const activeUser = rows[0];
    const token = signAppToken(activeUser, scope);

    return res.status(201).json({
      success: true,
      token,
      user: formatUserWithQuota(activeUser),
    });
  } catch (error) {
    return res.status(500).json({ error: "Registration failed", details: error.message });
  }
};

export const loginEmail = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");

    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "A valid email address is required." });
    }

    let [rows] = await pool.query(
      `SELECT id, email, name, avatar_url, password_hash, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE email = ?`,
      [email]
    );

    if (rows.length === 0) {
      const userId = crypto.randomUUID();
      const name = email
        .split("@")[0]
        .replace(/[._-]/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());
      const passwordHash = await bcrypt.hash(password || "PrepVoiceQuickAuth!", 10);

      await pool.query(
        `INSERT INTO \`${tables.users}\` (id, google_id, email, name, password_hash, plan, scans_used)
         VALUES (?, ?, ?, ?, ?, 'free', 0)`,
        [userId, `email_${userId}`, email, name, passwordHash]
      );
      [rows] = await pool.query(
        `SELECT id, email, name, avatar_url, password_hash, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE id = ?`,
        [userId]
      );
    } else if (password && rows[0].password_hash) {
      const ok = await bcrypt.compare(password, rows[0].password_hash);
      if (!ok) {
        return res.status(401).json({ error: "Invalid email or password." });
      }
    }

    const activeUser = rows[0];
    const token = signAppToken(activeUser, scope);

    return res.status(200).json({
      success: true,
      token,
      user: formatUserWithQuota(activeUser),
    });
  } catch (error) {
    return res.status(500).json({ error: "Login failed", details: error.message });
  }
};

export const demoLogin = async (req, res) => {
  try {
    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const email = scope === "prepvoice" ? "alex@prepvoice.ai" : "alex@resumeai.app";
    let [rows] = await pool.query(
      `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE email = ?`,
      [email]
    );

    if (rows.length === 0) {
      const userId = crypto.randomUUID();
      const passwordHash = await bcrypt.hash("DemoPass123!", 10);
      await pool.query(
        `INSERT INTO \`${tables.users}\` (id, google_id, email, name, password_hash, plan, scans_used, pro_expires_at)
         VALUES (?, ?, ?, 'Alex Morgan', ?, 'pro', 0, DATE_ADD(NOW(), INTERVAL 30 DAY))`,
        [userId, `demo_${userId}`, email, passwordHash]
      );
      [rows] = await pool.query(
        `SELECT id, email, name, avatar_url, plan, scans_used, monthly_free_used, monthly_free_month, pro_expires_at, daily_scans_used, daily_scans_date, created_at FROM \`${tables.users}\` WHERE id = ?`,
        [userId]
      );
    }

    const activeUser = rows[0];
    const token = signAppToken(activeUser, scope);

    return res.status(200).json({
      success: true,
      token,
      user: formatUserWithQuota(activeUser),
    });
  } catch (error) {
    return res.status(500).json({ error: "Demo login failed", details: error.message });
  }
};
