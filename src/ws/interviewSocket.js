import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { WebSocketServer } from "ws";
import { checkUserQuota, FREE_MONTHLY_LIMIT } from "../services/quotaService.js";
import {
  computeLiveTranscriptMetrics,
  evaluateTurn,
  extractKeywordsFromJD,
  generateQuestions,
} from "../services/voiceInterviewService.js";

const JWT_SECRET = process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026";
let wssInstance = null;

export function getActiveWsCount() {
  return wssInstance ? wssInstance.clients.size : 0;
}

function safeSend(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachInterviewSocket(server) {
  const wss = new WebSocketServer({ server, path: "/ws/prepvoice/interview" });
  wssInstance = wss;

  wss.on("connection", async (ws, req) => {
    // Strictly require signed 24-hour PrepVoice JWT in handshake query (?token=...)
    let userId = null;
    try {
      const reqUrl = new URL(req.url || "/ws/prepvoice/interview", "http://localhost");
      const token = reqUrl.searchParams.get("token");
      if (!token) {
        safeSend(ws, {
          type: "auth.error",
          code: "AUTH_REQUIRED",
          message: "Please sign in to connect to the Voice Interview Studio.",
        });
        ws.close(4001, "Authentication required");
        return;
      }

      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.app && decoded.app !== "prepvoice") {
        safeSend(ws, {
          type: "auth.error",
          code: "INVALID_SCOPE",
          sessionExpired: true,
          message: "Token does not belong to PrepVoice. Please sign in again.",
        });
        ws.close(4001, "Invalid app scope");
        return;
      }
      userId = decoded.id;
    } catch (err) {
      const expired = err?.name === "TokenExpiredError";
      safeSend(ws, {
        type: "auth.error",
        code: expired ? "SESSION_EXPIRED" : "INVALID_TOKEN",
        sessionExpired: expired,
        message: expired
          ? "Your 24-hour session has expired. Please sign in again."
          : "Invalid authentication token.",
      });
      ws.close(4001, "Invalid or expired token");
      return;
    }

    const quotaRes = await checkUserQuota(userId, "prepvoice");
    if (!quotaRes) {
      safeSend(ws, {
        type: "auth.error",
        code: "USER_NOT_FOUND",
        message: "Account not found.",
      });
      ws.close(4001, "Account not found");
      return;
    }

    if (!quotaRes.quota.isPro && quotaRes.quota.freeMonthlyUsed >= FREE_MONTHLY_LIMIT) {
      safeSend(ws, {
        type: "quota.exceeded",
        code: "UPGRADE_REQUIRED",
        message: `You have used all ${FREE_MONTHLY_LIMIT} free uses this month. Upgrade to Pro to continue!`,
        monthlyUsed: quotaRes.quota.freeMonthlyUsed,
        monthlyLimit: FREE_MONTHLY_LIMIT,
      });
      ws.close(4003, "Monthly free quota reached");
      return;
    }

    const connState = {
      id: `ws-${crypto.randomUUID().slice(0, 8)}`,
      userId,
      config: null,
      bargeIns: 0,
    };

    safeSend(ws, {
      type: "connection.ready",
      connectionId: connState.id,
      timestamp: new Date().toISOString(),
    });

    ws.on("message", async (rawBuffer) => {
      let msg;
      try {
        msg = JSON.parse(rawBuffer.toString("utf8"));
      } catch {
        safeSend(ws, { type: "error", message: "Invalid JSON payload." });
        return;
      }

      switch (msg.type) {
        case "ping": {
          safeSend(ws, { type: "pong", timestamp: Date.now() });
          break;
        }

        case "session.start": {
          const check = await checkUserQuota(connState.userId, "prepvoice");
          if (!check || (!check.quota.isPro && check.quota.freeMonthlyUsed >= FREE_MONTHLY_LIMIT)) {
            safeSend(ws, {
              type: "quota.exceeded",
              code: "UPGRADE_REQUIRED",
              message: `You have used all ${FREE_MONTHLY_LIMIT} free uses this month. Upgrade to Pro to continue!`,
            });
            return;
          }

          const config = msg.config || {
            roleTitle: "Software Engineer",
            companyStyle: "big-tech",
            roundType: "technical",
            difficulty: "pressure",
            durationMinutes: 15,
            interviewerVoice: "elena",
          };
          connState.config = config;
          const questions = generateQuestions(config);
          const detectedKeywords = extractKeywordsFromJD(config.jobDescription);

          safeSend(ws, {
            type: "session.ready",
            sessionId: `sess-${crypto.randomUUID().slice(0, 12)}`,
            questions,
            detectedKeywords,
          });
          break;
        }

        case "transcript.interim": {
          const metrics = computeLiveTranscriptMetrics({
            text: msg.text || "",
            elapsedSeconds: msg.elapsedSeconds || 4,
          });
          safeSend(ws, {
            type: "metrics.live",
            ...metrics,
          });
          break;
        }

        case "session.barge_in": {
          connState.bargeIns += 1;
          safeSend(ws, {
            type: "barge_in.ack",
            bargeIns: connState.bargeIns,
            timestamp: Date.now(),
          });
          break;
        }

        case "turn.submit": {
          const check = await checkUserQuota(connState.userId, "prepvoice");
          if (!check || (!check.quota.isPro && check.quota.freeMonthlyUsed >= FREE_MONTHLY_LIMIT)) {
            safeSend(ws, {
              type: "quota.exceeded",
              code: "UPGRADE_REQUIRED",
              message: `You have used all ${FREE_MONTHLY_LIMIT} free uses this month. Upgrade to Pro to continue!`,
            });
            return;
          }

          const cfg = msg.config || connState.config || {
            roleTitle: "Software Engineer",
            companyStyle: "big-tech",
            roundType: "technical",
            difficulty: "pressure",
            durationMinutes: 15,
            interviewerVoice: "elena",
          };

          const evaluation = await evaluateTurn({
            question: msg.question || "",
            answer: msg.answer || "",
            durationSeconds: msg.durationSeconds || 20,
            latencySeconds: msg.latencySeconds || 1.5,
            config: cfg,
            isFollowUp: Boolean(msg.isFollowUp),
          });

          const turn = {
            id: `turn-${crypto.randomUUID().slice(0, 10)}`,
            questionIndex: Number(msg.questionIndex || 0),
            isFollowUp: Boolean(msg.isFollowUp),
            question: msg.question || "",
            userAnswer: msg.answer || "",
            timestamp: new Date().toISOString(),
            evaluation,
          };

          safeSend(ws, {
            type: "turn.evaluated",
            turn,
            evaluation,
          });
          break;
        }

        default: {
          safeSend(ws, { type: "error", message: `Unknown event type: ${msg.type}` });
        }
      }
    });
  });

  return wss;
}
