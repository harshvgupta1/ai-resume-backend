import crypto from "node:crypto";
import { z } from "zod";
import { pool } from "../config/db.js";
import { getTables } from "../config/appTables.js";
import {
  checkUserQuota,
  consumeUserQuota,
  FREE_MONTHLY_LIMIT,
} from "../services/quotaService.js";
import {
  aggregateSessionSummary,
  evaluateTurn,
  extractKeywordsFromJD,
  generateQuestions,
} from "../services/voiceInterviewService.js";

const configSchema = z.object({
  id: z.string().optional(),
  roleTitle: z.string().min(1).max(180),
  companyStyle: z.enum(["big-tech", "startup", "enterprise", "general"]).default("big-tech"),
  roundType: z.enum(["behavioral", "technical", "system-design", "executive"]).default("technical"),
  difficulty: z.enum(["standard", "pressure"]).default("pressure"),
  durationMinutes: z.union([z.literal(5), z.literal(15), z.literal(30)]).default(15),
  interviewerVoice: z.enum(["elena", "marcus", "priya"]).default("elena"),
  jobDescription: z.string().optional(),
  targetQuestion: z.string().optional(),
});

const evaluateTurnSchema = z.object({
  question: z.string().min(3),
  answer: z.string().min(2),
  durationSeconds: z.number().min(1).default(20),
  latencySeconds: z.number().min(0).default(1.5),
  isFollowUp: z.boolean().default(false),
  config: configSchema,
});

const saveSessionSchema = z.object({
  id: z.string().optional(),
  config: configSchema,
  totalDurationSeconds: z.number().min(1).default(60),
  createdAt: z.string().optional(),
  completedAt: z.string().optional(),
  turns: z
    .array(
      z.object({
        id: z.string().optional(),
        questionIndex: z.number().int().min(0),
        isFollowUp: z.boolean(),
        question: z.string(),
        userAnswer: z.string(),
        timestamp: z.string().optional(),
        evaluation: z.object({
          overallScore: z.number(),
          wpm: z.number(),
          durationSeconds: z.number(),
          latencySeconds: z.number(),
          wordCount: z.number(),
          fillerHits: z.array(z.object({ word: z.string(), count: z.number() })),
          totalFillers: z.number(),
          star: z.object({
            situation: z.number(),
            task: z.number(),
            action: z.number(),
            result: z.number(),
          }),
          hasQuantifiedMetrics: z.boolean(),
          strengths: z.array(z.string()),
          improvements: z.array(z.string()),
          goldStandardRewrite: z.string(),
          followUpQuestion: z.string().optional(),
        }),
      })
    )
    .min(1),
});

function formatIso(dt) {
  if (!dt) return new Date().toISOString();
  return dt instanceof Date ? dt.toISOString() : new Date(dt).toISOString();
}

function formatSessionRow(row, turns = []) {
  return {
    id: row.id,
    config: {
      id: `cfg-${row.id}`,
      roleTitle: row.role_title,
      companyStyle: row.company_style,
      roundType: row.round_type,
      difficulty: row.difficulty,
      durationMinutes: Number(row.duration_minutes),
      interviewerVoice: row.interviewer_voice,
      jobDescription: row.job_description || "",
    },
    createdAt: formatIso(row.created_at),
    completedAt: formatIso(row.completed_at || row.created_at),
    totalDurationSeconds: Number(row.total_duration_seconds),
    overallScore: Number(row.overall_score),
    verdict: row.verdict,
    avgWpm: Number(row.avg_wpm),
    avgLatencySeconds: Number(row.avg_latency_seconds),
    totalFillers: Number(row.total_fillers),
    fillerSummary: JSON.parse(row.filler_summary_json || "[]"),
    starAverage: JSON.parse(row.star_average_json || "{}"),
    topStrengths: JSON.parse(row.top_strengths_json || "[]"),
    priorityFixes: JSON.parse(row.priority_fixes_json || "[]"),
    turns: turns.map((t) => ({
      id: t.id,
      questionIndex: Number(t.question_index),
      isFollowUp: Boolean(t.is_follow_up),
      question: t.question,
      userAnswer: t.user_answer,
      timestamp: formatIso(t.created_at),
      evaluation: {
        overallScore: Number(t.overall_score),
        wpm: Number(t.wpm),
        durationSeconds: Number(t.duration_seconds),
        latencySeconds: Number(t.latency_seconds),
        wordCount: Number(t.word_count),
        fillerHits: JSON.parse(t.filler_hits_json || "[]"),
        totalFillers: Number(t.total_fillers),
        star: JSON.parse(t.star_json || "{}"),
        hasQuantifiedMetrics: Boolean(t.has_quantified_metrics),
        strengths: JSON.parse(t.strengths_json || "[]"),
        improvements: JSON.parse(t.improvements_json || "[]"),
        goldStandardRewrite: t.gold_standard_rewrite,
        followUpQuestion: t.follow_up_question || undefined,
      },
    })),
  };
}

async function ensureInterviewQuotaAvailable(userId, res) {
  const result = await checkUserQuota(userId, "prepvoice");
  if (!result) {
    res.status(404).json({ error: "User account not found." });
    return null;
  }
  const { userRow, quota } = result;
  if (!quota.isPro && quota.freeMonthlyUsed >= FREE_MONTHLY_LIMIT) {
    res.status(403).json({
      error: `You have reached your limit of ${FREE_MONTHLY_LIMIT} free uses this month. Please upgrade to Pro to continue!`,
      upgradeRequired: true,
      freeSessionsUsed: quota.freeMonthlyUsed,
      freeSessionsLimit: FREE_MONTHLY_LIMIT,
      freeMonthlyRemaining: 0,
    });
    return null;
  }
  return { userRow, quota };
}

export async function generateQuestionsHandler(req, res, next) {
  try {
    const check = await ensureInterviewQuotaAvailable(req.user.id, res);
    if (!check) return;
    const config = configSchema.parse(req.body);
    const questions = generateQuestions(config);
    const keywords = extractKeywordsFromJD(config.jobDescription);
    return res.json({ questions, detectedKeywords: keywords });
  } catch (err) {
    return next(err);
  }
}

export async function evaluateTurnHandler(req, res, next) {
  try {
    const check = await ensureInterviewQuotaAvailable(req.user.id, res);
    if (!check) return;
    const payload = evaluateTurnSchema.parse(req.body);
    const evaluation = await evaluateTurn(payload);
    return res.json({ evaluation });
  } catch (err) {
    return next(err);
  }
}

export async function createSessionHandler(req, res, next) {
  try {
    const check = await ensureInterviewQuotaAvailable(req.user.id, res);
    if (!check) return;

    const payload = saveSessionSchema.parse(req.body);
    const sessionId = payload.id || `sess-${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date();
    const nowIso = now.toISOString();

    const summary = aggregateSessionSummary({
      id: sessionId,
      config: payload.config,
      turns: payload.turns.map((t, i) => ({
        ...t,
        id: t.id || `turn-${sessionId}-${i}`,
        timestamp: t.timestamp || nowIso,
      })),
      createdAt: payload.createdAt || nowIso,
      completedAt: payload.completedAt || nowIso,
      totalDurationSeconds: payload.totalDurationSeconds,
    });

    const { sessions: sessionsTable, turns: turnsTable } = getTables("prepvoice");
    await pool.query(
      `INSERT INTO \`${sessionsTable}\` (
        id, user_id, role_title, company_style, round_type, difficulty,
        duration_minutes, interviewer_voice, job_description, overall_score,
        verdict, avg_wpm, avg_latency_seconds, total_fillers,
        filler_summary_json, star_average_json, top_strengths_json,
        priority_fixes_json, total_duration_seconds, status, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)`,
      [
        summary.id,
        req.user.id,
        summary.config.roleTitle,
        summary.config.companyStyle,
        summary.config.roundType,
        summary.config.difficulty,
        summary.config.durationMinutes,
        summary.config.interviewerVoice,
        summary.config.jobDescription || "",
        summary.overallScore,
        summary.verdict,
        summary.avgWpm,
        summary.avgLatencySeconds,
        summary.totalFillers,
        JSON.stringify(summary.fillerSummary),
        JSON.stringify(summary.starAverage),
        JSON.stringify(summary.topStrengths),
        JSON.stringify(summary.priorityFixes),
        summary.totalDurationSeconds,
        new Date(summary.createdAt),
        new Date(summary.completedAt),
      ]
    );

    for (const turn of summary.turns) {
      await pool.query(
        `INSERT INTO \`${turnsTable}\` (
          id, session_id, question_index, is_follow_up, question, user_answer,
          duration_seconds, latency_seconds, wpm, word_count, total_fillers,
          filler_hits_json, star_json, overall_score, has_quantified_metrics,
          strengths_json, improvements_json, gold_standard_rewrite,
          follow_up_question, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          turn.id,
          summary.id,
          turn.questionIndex,
          turn.isFollowUp ? 1 : 0,
          turn.question,
          turn.userAnswer,
          turn.evaluation.durationSeconds,
          turn.evaluation.latencySeconds,
          turn.evaluation.wpm,
          turn.evaluation.wordCount,
          turn.evaluation.totalFillers,
          JSON.stringify(turn.evaluation.fillerHits),
          JSON.stringify(turn.evaluation.star),
          turn.evaluation.overallScore,
          turn.evaluation.hasQuantifiedMetrics ? 1 : 0,
          JSON.stringify(turn.evaluation.strengths),
          JSON.stringify(turn.evaluation.improvements),
          turn.evaluation.goldStandardRewrite,
          turn.evaluation.followUpQuestion || null,
          new Date(turn.timestamp),
        ]
      );
    }

    const updatedQuota = await consumeUserQuota(req.user.id, check.userRow, "prepvoice");

    return res.status(201).json({
      session: summary,
      quota: {
        plan: updatedQuota.plan,
        freeSessionsUsed: updatedQuota.freeMonthlyUsed,
        freeSessionsLimit: updatedQuota.isPro ? 999 : FREE_MONTHLY_LIMIT,
        freeMonthlyRemaining: updatedQuota.freeMonthlyRemaining,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function listSessionsHandler(req, res, next) {
  try {
    const { sessions: sessionsTable, turns: turnsTable } = getTables("prepvoice");
    const [rows] = req.user
      ? await pool.query(
          `SELECT * FROM \`${sessionsTable}\` WHERE user_id = ? OR user_id IS NULL ORDER BY created_at DESC LIMIT 50`,
          [req.user.id]
        )
      : await pool.query(`SELECT * FROM \`${sessionsTable}\` ORDER BY created_at DESC LIMIT 50`);

    const sessions = await Promise.all(
      rows.map(async (row) => {
        const [turns] = await pool.query(
          `SELECT * FROM \`${turnsTable}\` WHERE session_id = ? ORDER BY question_index ASC, is_follow_up ASC`,
          [row.id]
        );
        return formatSessionRow(row, turns);
      })
    );

    return res.json({ sessions });
  } catch (err) {
    return next(err);
  }
}

export async function getSessionHandler(req, res, next) {
  try {
    const { sessions: sessionsTable, turns: turnsTable } = getTables("prepvoice");
    const [rows] = await pool.query(`SELECT * FROM \`${sessionsTable}\` WHERE id = ?`, [
      req.params.id,
    ]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "Interview session not found." });
    }
    const [turns] = await pool.query(
      `SELECT * FROM \`${turnsTable}\` WHERE session_id = ? ORDER BY question_index ASC, is_follow_up ASC`,
      [req.params.id]
    );
    return res.json({ session: formatSessionRow(rows[0], turns) });
  } catch (err) {
    return next(err);
  }
}

export async function deleteSessionHandler(req, res, next) {
  try {
    const { sessions: sessionsTable } = getTables("prepvoice");
    const [rows] = await pool.query(`SELECT * FROM \`${sessionsTable}\` WHERE id = ?`, [
      req.params.id,
    ]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "Interview session not found." });
    }
    if (rows[0].user_id && req.user && rows[0].user_id !== req.user.id) {
      return res.status(403).json({ error: "Forbidden" });
    }
    await pool.query(`DELETE FROM \`${sessionsTable}\` WHERE id = ?`, [req.params.id]);
    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    return next(err);
  }
}
