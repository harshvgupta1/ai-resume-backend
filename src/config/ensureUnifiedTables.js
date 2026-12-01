import { pool } from "./db.js";
import { DEMO_SESSIONS_SEED } from "../services/voiceInterviewService.js";
import { RESUMEAI_TABLES, PREPVOICE_TABLES } from "./appTables.js";

async function tableExists(tableName) {
  const [rows] = await pool.query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName]
  );
  return rows.length > 0;
}

async function ensureUserTable(tableName) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${tableName}\` (
      id VARCHAR(36) PRIMARY KEY,
      google_id VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      name VARCHAR(255) NOT NULL,
      avatar_url TEXT NULL,
      password_hash VARCHAR(255) NULL,
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      plan VARCHAR(20) DEFAULT 'free',
      scans_used INT DEFAULT 0,
      pro_expires_at TIMESTAMP NULL DEFAULT NULL,
      daily_scans_used INT NOT NULL DEFAULT 0,
      daily_scans_date VARCHAR(10) NULL,
      monthly_free_used INT NOT NULL DEFAULT 0,
      monthly_free_month VARCHAR(7) NULL,
      UNIQUE KEY uk_google_id (google_id),
      UNIQUE KEY uk_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  const neededUserColumns = [
    { name: "password_hash", ddl: "VARCHAR(255) NULL" },
    { name: "monthly_free_used", ddl: "INT NOT NULL DEFAULT 0" },
    { name: "monthly_free_month", ddl: "VARCHAR(7) NULL" },
    { name: "daily_scans_used", ddl: "INT NOT NULL DEFAULT 0" },
    { name: "daily_scans_date", ddl: "VARCHAR(10) NULL" },
    { name: "pro_expires_at", ddl: "TIMESTAMP NULL DEFAULT NULL" },
  ];

  for (const col of neededUserColumns) {
    const [colRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [tableName, col.name]
    );
    if (colRows.length === 0) {
      try {
        await pool.query(`ALTER TABLE \`${tableName}\` ADD COLUMN ${col.name} ${col.ddl}`);
      } catch (alterErr) {
        if (alterErr?.code !== "ER_DUP_FIELDNAME") throw alterErr;
      }
    }
  }
}

async function ensureBillingTables(tables) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${tables.orders}\` (
      id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      razorpay_order_id VARCHAR(255) NOT NULL,
      plan VARCHAR(50) NOT NULL,
      billing_cycle ENUM('monthly','yearly') NOT NULL DEFAULT 'monthly',
      base_currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      base_amount DECIMAL(10,2) NOT NULL DEFAULT '9.00',
      exchange_rate DECIMAL(10,4) NOT NULL DEFAULT '86.0000',
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      subtotal INT NOT NULL DEFAULT 0,
      tax_rate DECIMAL(5,2) NOT NULL DEFAULT '18.00',
      tax_amount INT NOT NULL DEFAULT 0,
      amount INT NOT NULL,
      amount_formatted VARCHAR(50) NOT NULL DEFAULT '$0.00',
      payment_method_preference VARCHAR(30) DEFAULT 'auto',
      status ENUM('created','paid','failed') NOT NULL DEFAULT 'created',
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_user_id (user_id),
      INDEX idx_razorpay_order (razorpay_order_id),
      INDEX idx_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${tables.payments}\` (
      id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      order_id VARCHAR(255) NOT NULL,
      payment_id VARCHAR(255) NULL,
      signature VARCHAR(255) NULL,
      amount INT NOT NULL,
      currency VARCHAR(10) DEFAULT 'INR',
      plan VARCHAR(20) DEFAULT 'pro',
      status VARCHAR(50) DEFAULT 'created',
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_id (user_id),
      FOREIGN KEY (user_id) REFERENCES \`${tables.users}\`(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${tables.transactions}\` (
      id VARCHAR(36) PRIMARY KEY,
      order_id VARCHAR(36) NOT NULL,
      user_id VARCHAR(36) NOT NULL,
      razorpay_order_id VARCHAR(255) NOT NULL,
      razorpay_payment_id VARCHAR(255) NOT NULL,
      razorpay_signature VARCHAR(255) NOT NULL,
      amount INT NOT NULL,
      currency VARCHAR(10) NOT NULL,
      subtotal INT NOT NULL DEFAULT 0,
      tax_rate DECIMAL(5,2) NOT NULL DEFAULT '18.00',
      tax_amount INT NOT NULL DEFAULT 0,
      amount_formatted VARCHAR(50) NOT NULL,
      payment_method VARCHAR(50) DEFAULT 'card',
      status ENUM('success','failed','refunded') DEFAULT 'success',
      created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_razorpay_payment (razorpay_payment_id),
      INDEX idx_user_id (user_id),
      INDEX idx_order_id (order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`${tables.subscriptions}\` (
      id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL,
      order_id VARCHAR(36) NULL,
      transaction_id VARCHAR(36) NULL,
      plan VARCHAR(50) NOT NULL DEFAULT 'pro_monthly',
      billing_cycle ENUM('monthly','yearly') NOT NULL DEFAULT 'monthly',
      status ENUM('active','expired','cancelled','past_due') NOT NULL DEFAULT 'active',
      amount INT NOT NULL DEFAULT 49900,
      currency VARCHAR(10) NOT NULL DEFAULT 'INR',
      razorpay_order_id VARCHAR(255) NULL,
      razorpay_payment_id VARCHAR(255) NULL,
      razorpay_subscription_id VARCHAR(255) NULL,
      current_period_start TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      current_period_end TIMESTAMP NOT NULL,
      cancel_at_period_end TINYINT(1) NOT NULL DEFAULT 0,
      cancelled_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_user_id (user_id),
      INDEX idx_status (status),
      INDEX idx_period_end (current_period_end)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
}

async function copyIfTargetEmpty(sourceTable, targetTable, sqlCopy) {
  if (!(await tableExists(sourceTable))) return;
  const [rows] = await pool.query(`SELECT COUNT(*) AS total FROM \`${targetTable}\``);
  if (Number(rows[0]?.total || 0) === 0) {
    await pool.query(sqlCopy);
  }
}

/**
 * Ensures completely isolated MySQL tables exist for BOTH apps inside Cloud SQL
 * (`resumeai_*` and `prepvoice_*`) and safely copies legacy data without
 * dropping any legacy tables still referenced by existing deployments.
 */
export async function ensureUnifiedTables() {
  try {
    // 1. ResumeAI App Tables (`resumeai_*`)
    await ensureUserTable(RESUMEAI_TABLES.users);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`${RESUMEAI_TABLES.resumes}\` (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NULL,
        candidate_name VARCHAR(255) NULL,
        file_name VARCHAR(255) NULL,
        file_size INT NULL,
        raw_text LONGTEXT NOT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`${RESUMEAI_TABLES.matchAnalyses}\` (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NULL,
        resume_id VARCHAR(36) NULL,
        target_role VARCHAR(255) NULL,
        job_description LONGTEXT NOT NULL,
        match_score INT NOT NULL,
        verdict VARCHAR(50) NOT NULL,
        matching_skills JSON NOT NULL,
        missing_skills JSON NOT NULL,
        strengths JSON NOT NULL,
        improvements JSON NOT NULL,
        suggested_edits JSON NOT NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id),
        INDEX idx_resume (resume_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`${RESUMEAI_TABLES.jobApplications}\` (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NULL,
        company VARCHAR(255) NOT NULL,
        role VARCHAR(255) NOT NULL,
        salary VARCHAR(100) NULL,
        location VARCHAR(100) NULL,
        status ENUM('applied','interviewing','offered','rejected') DEFAULT 'applied',
        match_score INT NULL,
        applied_date VARCHAR(50) NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await ensureBillingTables(RESUMEAI_TABLES);

    // 2. PrepVoice App Tables (`prepvoice_*`)
    await ensureUserTable(PREPVOICE_TABLES.users);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`${PREPVOICE_TABLES.sessions}\` (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(36) NULL,
        role_title VARCHAR(180) NOT NULL,
        company_style VARCHAR(40) NOT NULL,
        round_type VARCHAR(40) NOT NULL,
        difficulty VARCHAR(40) NOT NULL,
        duration_minutes INT NOT NULL DEFAULT 15,
        interviewer_voice VARCHAR(40) NOT NULL DEFAULT 'elena',
        job_description TEXT NULL,
        overall_score INT NOT NULL DEFAULT 0,
        verdict VARCHAR(40) NOT NULL DEFAULT 'Needs Practice',
        avg_wpm INT NOT NULL DEFAULT 0,
        avg_latency_seconds DOUBLE NOT NULL DEFAULT 0,
        total_fillers INT NOT NULL DEFAULT 0,
        filler_summary_json LONGTEXT NOT NULL,
        star_average_json LONGTEXT NOT NULL,
        top_strengths_json LONGTEXT NOT NULL,
        priority_fixes_json LONGTEXT NOT NULL,
        total_duration_seconds INT NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'completed',
        created_at DATETIME NOT NULL,
        completed_at DATETIME NULL,
        INDEX idx_interview_user (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`${PREPVOICE_TABLES.turns}\` (
        id VARCHAR(64) PRIMARY KEY,
        session_id VARCHAR(64) NOT NULL,
        question_index INT NOT NULL,
        is_follow_up TINYINT(1) NOT NULL DEFAULT 0,
        question TEXT NOT NULL,
        user_answer LONGTEXT NOT NULL,
        duration_seconds INT NOT NULL DEFAULT 0,
        latency_seconds DOUBLE NOT NULL DEFAULT 0,
        wpm INT NOT NULL DEFAULT 0,
        word_count INT NOT NULL DEFAULT 0,
        total_fillers INT NOT NULL DEFAULT 0,
        filler_hits_json TEXT NOT NULL,
        star_json TEXT NOT NULL,
        overall_score INT NOT NULL DEFAULT 0,
        has_quantified_metrics TINYINT(1) NOT NULL DEFAULT 0,
        strengths_json LONGTEXT NOT NULL,
        improvements_json LONGTEXT NOT NULL,
        gold_standard_rewrite LONGTEXT NOT NULL,
        follow_up_question TEXT NULL,
        created_at DATETIME NOT NULL,
        INDEX idx_turns_session (session_id),
        FOREIGN KEY (session_id) REFERENCES \`${PREPVOICE_TABLES.sessions}\`(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await ensureBillingTables(PREPVOICE_TABLES);

    // 3. One-time safe migration from legacy unprefixed tables into app-isolated tables
    await copyIfTargetEmpty(
      "users",
      RESUMEAI_TABLES.users,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.users}\`
       (id, google_id, email, name, avatar_url, password_hash, created_at, last_login_at, plan, scans_used, pro_expires_at, daily_scans_used, daily_scans_date, monthly_free_used, monthly_free_month)
       SELECT id, google_id, email, name, avatar_url, password_hash, created_at, last_login_at, plan, scans_used, pro_expires_at, daily_scans_used, daily_scans_date, monthly_free_used, monthly_free_month FROM users`
    );
    await copyIfTargetEmpty(
      "resumes",
      RESUMEAI_TABLES.resumes,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.resumes}\` SELECT * FROM resumes`
    );
    await copyIfTargetEmpty(
      "match_analyses",
      RESUMEAI_TABLES.matchAnalyses,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.matchAnalyses}\` SELECT * FROM match_analyses`
    );
    await copyIfTargetEmpty(
      "job_applications",
      RESUMEAI_TABLES.jobApplications,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.jobApplications}\` SELECT * FROM job_applications`
    );
    await copyIfTargetEmpty(
      "orders",
      RESUMEAI_TABLES.orders,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.orders}\` SELECT * FROM orders WHERE plan NOT LIKE 'prepvoice%'`
    );
    await copyIfTargetEmpty(
      "payments",
      RESUMEAI_TABLES.payments,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.payments}\` SELECT * FROM payments WHERE plan NOT LIKE 'prepvoice%'`
    );
    await copyIfTargetEmpty(
      "transactions",
      RESUMEAI_TABLES.transactions,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.transactions}\` SELECT * FROM transactions`
    );
    await copyIfTargetEmpty(
      "subscriptions",
      RESUMEAI_TABLES.subscriptions,
      `INSERT IGNORE INTO \`${RESUMEAI_TABLES.subscriptions}\` SELECT * FROM subscriptions WHERE plan NOT LIKE 'prepvoice%'`
    );

    await copyIfTargetEmpty(
      "users",
      PREPVOICE_TABLES.users,
      `INSERT IGNORE INTO \`${PREPVOICE_TABLES.users}\`
       (id, google_id, email, name, avatar_url, password_hash, created_at, last_login_at, plan, scans_used, pro_expires_at, daily_scans_used, daily_scans_date, monthly_free_used, monthly_free_month)
       SELECT id, google_id, email, name, avatar_url, password_hash, created_at, last_login_at, plan, 0, pro_expires_at, 0, NULL, monthly_free_used, monthly_free_month FROM users`
    );
    await copyIfTargetEmpty(
      "interview_sessions",
      PREPVOICE_TABLES.sessions,
      `INSERT IGNORE INTO \`${PREPVOICE_TABLES.sessions}\` SELECT * FROM interview_sessions`
    );
    await copyIfTargetEmpty(
      "interview_turns",
      PREPVOICE_TABLES.turns,
      `INSERT IGNORE INTO \`${PREPVOICE_TABLES.turns}\` SELECT * FROM interview_turns`
    );
    await copyIfTargetEmpty(
      "orders",
      PREPVOICE_TABLES.orders,
      `INSERT IGNORE INTO \`${PREPVOICE_TABLES.orders}\` SELECT * FROM orders WHERE plan LIKE 'prepvoice%'`
    );
    await copyIfTargetEmpty(
      "subscriptions",
      PREPVOICE_TABLES.subscriptions,
      `INSERT IGNORE INTO \`${PREPVOICE_TABLES.subscriptions}\` SELECT * FROM subscriptions WHERE plan LIKE 'prepvoice%'`
    );

    // 4. Seed PrepVoice sample session cleanly if prepvoice_interview_sessions is empty
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM \`${PREPVOICE_TABLES.sessions}\``
    );
    if (Number(countRows[0]?.total || 0) === 0) {
      for (const s of DEMO_SESSIONS_SEED) {
        await pool.query(
          `INSERT INTO \`${PREPVOICE_TABLES.sessions}\` (
            id, user_id, role_title, company_style, round_type, difficulty,
            duration_minutes, interviewer_voice, job_description, overall_score,
            verdict, avg_wpm, avg_latency_seconds, total_fillers,
            filler_summary_json, star_average_json, top_strengths_json,
            priority_fixes_json, total_duration_seconds, status, created_at, completed_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)`,
          [
            s.id,
            s.config.roleTitle,
            s.config.companyStyle,
            s.config.roundType,
            s.config.difficulty,
            s.config.durationMinutes,
            s.config.interviewerVoice,
            s.config.jobDescription || "",
            s.overallScore,
            s.verdict,
            s.avgWpm,
            s.avgLatencySeconds,
            s.totalFillers,
            JSON.stringify(s.fillerSummary),
            JSON.stringify(s.starAverage),
            JSON.stringify(s.topStrengths),
            JSON.stringify(s.priorityFixes),
            s.totalDurationSeconds,
            new Date(s.createdAt),
            new Date(s.completedAt),
          ]
        );

        for (const t of s.turns) {
          await pool.query(
            `INSERT INTO \`${PREPVOICE_TABLES.turns}\` (
              id, session_id, question_index, is_follow_up, question, user_answer,
              duration_seconds, latency_seconds, wpm, word_count, total_fillers,
              filler_hits_json, star_json, overall_score, has_quantified_metrics,
              strengths_json, improvements_json, gold_standard_rewrite,
              follow_up_question, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              t.id,
              s.id,
              t.questionIndex,
              t.isFollowUp ? 1 : 0,
              t.question,
              t.userAnswer,
              t.evaluation.durationSeconds,
              t.evaluation.latencySeconds,
              t.evaluation.wpm,
              t.evaluation.wordCount,
              t.evaluation.totalFillers,
              JSON.stringify(t.evaluation.fillerHits),
              JSON.stringify(t.evaluation.star),
              t.evaluation.overallScore,
              t.evaluation.hasQuantifiedMetrics ? 1 : 0,
              JSON.stringify(t.evaluation.strengths),
              JSON.stringify(t.evaluation.improvements),
              t.evaluation.goldStandardRewrite,
              t.evaluation.followUpQuestion || null,
              new Date(t.timestamp),
            ]
          );
        }
      }
      console.log("✅ Seeded PrepVoice sample session into prepvoice_interview_sessions.");
    }

    console.log("✅ [MySQL] Isolated app tables verified (`resumeai_*` & `prepvoice_*`).");
    return true;
  } catch (err) {
    console.warn("⚠️  [MySQL Schema Isolation Warning]:", err.message);
    return false;
  }
}
