import { pool } from "./db.js";
import { DEMO_SESSIONS_SEED } from "../services/voiceInterviewService.js";

/**
 * Ensures PrepVoice + unified auth schema additions exist safely in MySQL Cloud SQL
 * without altering any existing ResumeAI data.
 */
export async function ensureUnifiedTables() {
  try {
    // 1. Ensure unified columns on `users`: password_hash, monthly_free_used, monthly_free_month
    const neededUserColumns = [
      { name: "password_hash", ddl: "VARCHAR(255) NULL" },
      { name: "monthly_free_used", ddl: "INT NOT NULL DEFAULT 0" },
      { name: "monthly_free_month", ddl: "VARCHAR(7) NULL" },
    ];
    for (const col of neededUserColumns) {
      const [colRows] = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
        [col.name]
      );
      if (colRows.length === 0) {
        try {
          await pool.query(`ALTER TABLE users ADD COLUMN ${col.name} ${col.ddl}`);
          console.log(`✅ Added \`${col.name}\` column to \`users\` table.`);
        } catch (alterErr) {
          if (alterErr?.code !== "ER_DUP_FIELDNAME") throw alterErr;
        }
      }
    }

    // 2. Interview Sessions table (PrepVoice)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS interview_sessions (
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

    // 3. Interview Turns table (PrepVoice)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS interview_turns (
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
        FOREIGN KEY (session_id) REFERENCES interview_sessions(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 4. Seed demo session cleanly if empty
    const [countRows] = await pool.query(`SELECT COUNT(*) AS total FROM interview_sessions`);
    if (Number(countRows[0]?.total || 0) === 0) {
      for (const s of DEMO_SESSIONS_SEED) {
        await pool.query(
          `INSERT INTO interview_sessions (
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
            `INSERT INTO interview_turns (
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
      console.log("✅ Seeded PrepVoice sample session into Cloud SQL MySQL.");
    }

    console.log("✅ [MySQL] Unified tables verified (ResumeAI + PrepVoice).");
    return true;
  } catch (err) {
    console.warn("⚠️  [MySQL Unified Schema Warning]:", err.message);
    return false;
  }
}
