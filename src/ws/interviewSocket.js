import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import {
  computeLiveTranscriptMetrics,
  evaluateTurn,
  extractKeywordsFromJD,
  generateQuestions,
} from "../services/voiceInterviewService.js";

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
  const wss = new WebSocketServer({ server, path: "/ws/interview" });
  wssInstance = wss;

  wss.on("connection", (ws) => {
    const connState = {
      id: `ws-${crypto.randomUUID().slice(0, 8)}`,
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
