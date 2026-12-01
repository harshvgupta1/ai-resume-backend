import crypto from "crypto";
import jwt from "jsonwebtoken";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

import { pool } from "../config/db.js";
import { getTables, normalizeAppScope } from "../config/appTables.js";
import { getGeminiModel } from "../config/gemini.js";
import {
  checkUserQuota,
  FREE_MONTHLY_LIMIT,
  PRO_DAILY_LIMIT,
} from "../services/quotaService.js";

const JWT_SECRET = process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026";

export const uploadAndParseResume = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No resume file was uploaded." });
    }

    let extractedText = "";

    if (req.file.mimetype === "application/pdf") {
      const parsed = await pdfParse(req.file.buffer);
      extractedText = parsed.text;
    } else {
      // Plain text or utf-8 fallback
      extractedText = req.file.buffer.toString("utf-8");
    }

    if (!extractedText.trim()) {
      return res.status(400).json({ error: "Could not extract text from the provided document." });
    }

    // Extract user from token
    const authHeader = req.headers.authorization;
    let userId = null;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      try {
        const token = authHeader.split(" ")[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        userId = decoded.id;
      } catch (e) {
        if (e.name === "TokenExpiredError") {
          return res.status(401).json({
            error: "Your 24-hour session has expired. Please sign in again.",
            sessionExpired: true,
          });
        }
      }
    }

    // Require sign in so free uses (3/month) are strictly tracked per account
    if (!userId) {
      return res.status(401).json({
        error: "Please sign in to use this feature (max 3 free uses/month).",
        requiresAuth: true,
      });
    }

    const scope = normalizeAppScope(req.appScope);
    const tables = getTables(scope);
    const quotaResult = await checkUserQuota(userId, scope);
    if (!quotaResult) {
      return res.status(404).json({ error: "User account not found." });
    }

    const { userRow: userRecord, quota } = quotaResult;
    const isPro = quota.isPro;

    if (!isPro && quota.freeMonthlyUsed >= FREE_MONTHLY_LIMIT) {
      return res.status(403).json({
        error: `You have used all ${FREE_MONTHLY_LIMIT} free uses this month. Upgrade to Pro for unlimited access!`,
        upgradeRequired: true,
        scansUsed: quota.freeMonthlyUsed,
        scansLimit: FREE_MONTHLY_LIMIT,
        scansRemaining: 0,
      });
    }

    if (isPro && quota.dailyScansUsed >= PRO_DAILY_LIMIT) {
      return res.status(403).json({
        error: `You have reached your daily limit of ${PRO_DAILY_LIMIT} scans. Your daily quota resets tomorrow!`,
        dailyLimitReached: true,
        scansUsed: quota.dailyScansUsed,
        scansLimit: PRO_DAILY_LIMIT,
        scansRemaining: 0,
      });
    }

    const resumeId = crypto.randomUUID();

    // Save resume to MySQL (ResumeAI table)
    try {
      await pool.query(
        `INSERT INTO \`${tables.resumes}\` (id, user_id, candidate_name, file_name, file_size, raw_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          resumeId,
          userId,
          req.body.candidateName || null,
          req.file.originalname,
          req.file.size,
          extractedText,
        ]
      );
    } catch (dbErr) {
      try {
        await pool.query(
          `INSERT INTO \`${tables.resumes}\` (id, candidate_name, file_name, file_size, raw_text)
           VALUES (?, ?, ?, ?, ?)`,
          [
            resumeId,
            req.body.candidateName || null,
            req.file.originalname,
            req.file.size,
            extractedText,
          ]
        );
      } catch (fallbackErr) {
        console.warn("[MySQL] Warning: Could not save resume record to database:", fallbackErr.message);
      }
    }

    // If jobDescription was sent in the same multipart request, immediately run match analysis!
    if (req.body.jobDescription) {
      req.body.resumeText = extractedText;
      req.body.resumeId = resumeId;
      req.userId = userId;
      req.userPlan = quota.plan;
      req.scansUsed = quota.used;
      const { matchResume } = await import("./aiController.js");
      return matchResume(req, res);
    }

    return res.status(200).json({
      success: true,
      resumeId,
      fileName: req.file.originalname,
      characterCount: extractedText.length,
      extractedSnippet: extractedText.slice(0, 300) + "...",
    });
  } catch (error) {
    console.error("Error processing resume upload:", error);
    return res.status(500).json({
      error: "Failed to parse resume document.",
      details: error.message,
    });
  }
};

export const getResumeById = async (req, res) => {
  try {
    const tables = getTables(req.appScope);
    const { id } = req.params;
    const [rows] = await pool.query(`SELECT id, candidate_name, file_name, file_size, created_at FROM \`${tables.resumes}\` WHERE id = ?`, [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "Resume not found." });
    }
    return res.status(200).json(rows[0]);
  } catch (error) {
    return res.status(500).json({ error: "Failed to retrieve resume.", details: error.message });
  }
};
