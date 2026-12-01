import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import jwt from "jsonwebtoken";
import WebSocket from "ws";

process.env.NODE_ENV = "test";

import { createApp } from "../src/app.js";
import { pool } from "../src/config/db.js";
import { RESUMEAI_TABLES, PREPVOICE_TABLES } from "../src/config/appTables.js";
import { RAZORPAY_CONFIG } from "../src/config/razorpay.js";
import { ensureUnifiedTables } from "../src/config/ensureUnifiedTables.js";
import { attachInterviewSocket } from "../src/ws/interviewSocket.js";

let server;
let rootUrl;
let resumeApi;
let prepApi;
let prepWsUrl;

const resumeCleanupUserIds = [];
const prepCleanupUserIds = [];

before(async () => {
  await ensureUnifiedTables();
  const app = createApp();
  server = http.createServer(app);
  attachInterviewSocket(server);

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      rootUrl = `http://127.0.0.1:${addr.port}`;
      resumeApi = `${rootUrl}/api/resumeai`;
      prepApi = `${rootUrl}/api/prepvoice`;
      prepWsUrl = `ws://127.0.0.1:${addr.port}/ws/prepvoice/interview`;
      resolve();
    });
  });
});

after(async () => {
  for (const uid of resumeCleanupUserIds) {
    try {
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.transactions}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.payments}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.orders}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.subscriptions}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.matchAnalyses}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.resumes}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${RESUMEAI_TABLES.users}\` WHERE id = ?`, [uid]);
    } catch {}
  }
  for (const uid of prepCleanupUserIds) {
    try {
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.transactions}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.payments}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.orders}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.subscriptions}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.sessions}\` WHERE user_id = ?`, [uid]);
      await pool.query(`DELETE FROM \`${PREPVOICE_TABLES.users}\` WHERE id = ?`, [uid]);
    } catch {}
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

const sampleEvaluation = {
  overallScore: 82,
  wpm: 142,
  durationSeconds: 20,
  latencySeconds: 1.4,
  wordCount: 48,
  fillerHits: [],
  totalFillers: 0,
  star: { situation: 80, task: 80, action: 85, result: 83 },
  hasQuantifiedMetrics: true,
  strengths: ["Quantified latency improvement clearly"],
  improvements: ["Include rollback strategy briefly"],
  goldStandardRewrite: "We indexed slow joins and reduced p95 latency by 75%.",
};

describe("App-Isolated Unified Backend (ResumeAI + PrepVoice)", () => {
  let resumeToken = "";
  let prepToken = "";

  it("GET /health & /api/health confirm backend runtime", async () => {
    const res1 = await fetch(`${rootUrl}/health`);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.status, "ok");
    assert.ok(body1.services.includes("resume-ats"));
    assert.ok(body1.services.includes("prepvoice-ws"));

    const res2 = await fetch(`${rootUrl}/api/health`);
    assert.equal(res2.status, 200);
  });

  it("ResumeAI and PrepVoice use completely separate MySQL tables, API endpoints, and scoped JWTs", async () => {
    const sharedEmail = `isolated_${Date.now()}@example.com`;

    // Mismatched confirmPassword check
    const mismatchReg = await fetch(`${prepApi}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Mismatch",
        email: sharedEmail,
        password: "PasswordOne1",
        confirmPassword: "PasswordTwo2",
      }),
    });
    assert.equal(mismatchReg.status, 400);

    // 1. Register user on ResumeAI -> stored ONLY in resumeai_users
    const resumeReg = await fetch(`${resumeApi}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Resume Candidate",
        email: sharedEmail,
        password: "ResumePassword1!",
        confirmPassword: "ResumePassword1!",
      }),
    });
    assert.equal(resumeReg.status, 201);
    const resumeData = await resumeReg.json();
    resumeToken = resumeData.token;
    resumeCleanupUserIds.push(resumeData.user.id);

    const [inPrep] = await pool.query(
      `SELECT id FROM \`${PREPVOICE_TABLES.users}\` WHERE email = ?`,
      [sharedEmail]
    );
    assert.equal(inPrep.length, 0, "ResumeAI user must NOT exist in prepvoice_users");

    // 2. Register same email independently on PrepVoice -> stored in prepvoice_users
    const prepReg = await fetch(`${prepApi}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Voice Candidate",
        email: sharedEmail,
        password: "VoicePassword1!",
        confirmPassword: "VoicePassword1!",
      }),
    });
    assert.equal(prepReg.status, 201);
    const prepData = await prepReg.json();
    prepToken = prepData.token;
    prepCleanupUserIds.push(prepData.user.id);
    assert.notEqual(prepData.user.id, resumeData.user.id);

    // Upgrade ONLY PrepVoice user to Pro -> ResumeAI user remains free
    const upgPrep = await fetch(`${prepApi}/auth/upgrade`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${prepToken}`,
      },
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(upgPrep.status, 200);
    const upgPrepBody = await upgPrep.json();
    assert.equal(upgPrepBody.user.plan, "pro");

    const meResumeAfter = await fetch(`${resumeApi}/auth/me`, {
      headers: { Authorization: `Bearer ${resumeToken}` },
    });
    assert.equal(meResumeAfter.status, 200);
    const meResumeBody = await meResumeAfter.json();
    assert.equal(meResumeBody.user.plan, "free");

    // Upgrade ResumeAI user cleanly too
    const upgResume = await fetch(`${resumeApi}/auth/upgrade`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resumeToken}`,
      },
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(upgResume.status, 200);

    // Cross-app JWT rejection: PrepVoice token cannot access ResumeAI endpoints & vice versa
    const crossResume = await fetch(`${resumeApi}/ai/history`, {
      headers: { Authorization: `Bearer ${prepToken}` },
    });
    assert.equal(crossResume.status, 401);

    const crossPrep = await fetch(`${prepApi}/interviews`, {
      headers: { Authorization: `Bearer ${resumeToken}` },
    });
    assert.equal(crossPrep.status, 401);

    // Expired JWT enforcement
    const expiredJwt = jwt.sign(
      { id: prepData.user.id, email: sharedEmail, name: "Voice Candidate", app: "prepvoice" },
      process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026",
      { expiresIn: "-1s" }
    );
    const expiredRes = await fetch(`${prepApi}/interviews`, {
      headers: { Authorization: `Bearer ${expiredJwt}` },
    });
    assert.equal(expiredRes.status, 401);
    const expiredBody = await expiredRes.json();
    assert.equal(expiredBody.sessionExpired, true);
  });

  it("ResumeAI isolated routes (/api/resumeai/*) reject unauthenticated requests and serve authorized calls", async () => {
    const rateRes = await fetch(`${resumeApi}/payment/exchange-rate`);
    assert.equal(rateRes.status, 200);
    const rateJson = await rateRes.json();
    assert.ok(Number(rateJson.rate) > 40);

    const noAuthMatch = await fetch(`${resumeApi}/ai/match`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(noAuthMatch.status, 401);

    const histRes = await fetch(`${resumeApi}/ai/history`, {
      headers: { Authorization: `Bearer ${resumeToken}` },
    });
    assert.equal(histRes.status, 200);

    const jobsRes = await fetch(`${resumeApi}/jobs`, {
      headers: { Authorization: `Bearer ${resumeToken}` },
    });
    assert.equal(jobsRes.status, 200);
  });

  it("PrepVoice isolated REST routes (/api/prepvoice/interviews) persist & retrieve from prepvoice_interview_sessions", async () => {
    const noAuthList = await fetch(`${prepApi}/interviews`);
    assert.equal(noAuthList.status, 401);

    const qRes = await fetch(`${prepApi}/interviews/questions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${prepToken}`,
      },
      body: JSON.stringify({
        roleTitle: "Principal Engineer",
        companyStyle: "big-tech",
        roundType: "technical",
        difficulty: "pressure",
        durationMinutes: 15,
        interviewerVoice: "elena",
        jobDescription: "Experience with Node.js, Redis, and MySQL.",
      }),
    });
    assert.equal(qRes.status, 200);
    const qJson = await qRes.json();
    assert.equal(qJson.questions.length, 4);
    assert.ok(qJson.detectedKeywords.includes("Redis"));

    const evalRes = await fetch(`${prepApi}/interviews/evaluate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${prepToken}`,
      },
      body: JSON.stringify({
        question: qJson.questions[0],
        answer:
          "At my previous team I optimized slow MySQL queries, added Redis caching, and reduced p95 latency by 80% down to 110ms.",
        durationSeconds: 18,
        latencySeconds: 1.5,
        isFollowUp: false,
        config: {
          roleTitle: "Principal Engineer",
          companyStyle: "big-tech",
          roundType: "technical",
          difficulty: "pressure",
          durationMinutes: 15,
          interviewerVoice: "elena",
        },
      }),
    });
    assert.equal(evalRes.status, 200);
    const evalJson = await evalRes.json();
    assert.ok(evalJson.evaluation.overallScore >= 50);

    const createRes = await fetch(`${prepApi}/interviews`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${prepToken}`,
      },
      body: JSON.stringify({
        config: {
          roleTitle: "Principal Engineer",
          companyStyle: "big-tech",
          roundType: "technical",
          difficulty: "pressure",
          durationMinutes: 15,
          interviewerVoice: "elena",
        },
        totalDurationSeconds: 150,
        turns: [
          {
            questionIndex: 0,
            isFollowUp: false,
            question: qJson.questions[0],
            userAnswer:
              "At my previous team I optimized MySQL indexes and cut p95 latency by 80%.",
            evaluation: evalJson.evaluation,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    const getRes = await fetch(`${prepApi}/interviews/${created.session.id}`, {
      headers: { Authorization: `Bearer ${prepToken}` },
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.session.turns.length, 1);

    const delRes = await fetch(`${prepApi}/interviews/${created.session.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${prepToken}` },
    });
    assert.equal(delRes.status, 200);
  });

  it("WebSocket /ws/prepvoice/interview rejects unauth & cross-app tokens and streams live metrics cleanly", async () => {
    const unauthClose = await new Promise((resolve, reject) => {
      const ws = new WebSocket(prepWsUrl);
      const msgs = [];
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Unauth WS test timed out"));
      }, 4000);
      ws.on("message", (raw) => {
        try {
          msgs.push(JSON.parse(raw.toString("utf8")));
        } catch {}
      });
      ws.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, msgs });
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(unauthClose.code, 4001);

    // Cross-app token rejection over WebSocket
    const crossWsClose = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${prepWsUrl}?token=${encodeURIComponent(resumeToken)}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Cross-app WS test timed out"));
      }, 4000);
      ws.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(crossWsClose, 4001);

    const events = [];
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${prepWsUrl}?token=${encodeURIComponent(prepToken)}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WebSocket test timed out"));
      }, 5000);

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8"));
          events.push(msg.type);

          if (msg.type === "connection.ready") {
            ws.send(
              JSON.stringify({
                type: "session.start",
                config: {
                  roleTitle: "Frontend Engineer",
                  companyStyle: "startup",
                  roundType: "technical",
                  difficulty: "standard",
                  durationMinutes: 5,
                  interviewerVoice: "elena",
                },
              })
            );
          } else if (msg.type === "session.ready") {
            ws.send(
              JSON.stringify({
                type: "transcript.interim",
                text: "Um like we improved LCP by 40 percent",
                elapsedSeconds: 5,
              })
            );
          } else if (msg.type === "metrics.live") {
            assert.equal(msg.totalFillers, 2);
            ws.send(
              JSON.stringify({
                type: "turn.submit",
                questionIndex: 0,
                isFollowUp: false,
                question: "How did you improve LCP?",
                answer:
                  "During our checkout redesign I led a bundle optimization, implemented route-based code splitting, and reduced JavaScript payload by 45%, cutting LCP to 1.4s.",
                durationSeconds: 12,
                latencySeconds: 1.2,
              })
            );
          } else if (msg.type === "turn.evaluated") {
            assert.ok(msg.evaluation.overallScore >= 50);
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        } catch (assertErr) {
          clearTimeout(timer);
          ws.close();
          reject(assertErr);
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.deepEqual(events, [
      "connection.ready",
      "session.ready",
      "metrics.live",
      "turn.evaluated",
    ]);
  });

  it("Enforces 3 free uses/month cap inside prepvoice_users & unlocks via Razorpay /api/prepvoice/billing/verify", async () => {
    const email = `billing_quota_${Date.now()}@example.com`;
    const regRes = await fetch(`${prepApi}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Billing Quota User",
        email,
        password: "Password123!",
      }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    const freeToken = regJson.token;
    prepCleanupUserIds.push(regJson.user.id);
    assert.equal(regJson.user.freeSessionsLimit, 3);
    assert.equal(regJson.user.freeMonthlyRemaining, 3);

    for (let i = 0; i < 3; i += 1) {
      const saveRes = await fetch(`${prepApi}/interviews`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${freeToken}`,
        },
        body: JSON.stringify({
          config: {
            roleTitle: `Backend Engineer ${i + 1}`,
            companyStyle: "startup",
            roundType: "technical",
            difficulty: "standard",
            durationMinutes: 15,
            interviewerVoice: "elena",
          },
          totalDurationSeconds: 60,
          turns: [
            {
              questionIndex: 0,
              isFollowUp: false,
              question: "Tell me about a bottleneck you fixed.",
              userAnswer: "I indexed slow MySQL joins and reduced p95 latency by 75%.",
              evaluation: sampleEvaluation,
            },
          ],
        }),
      });
      assert.equal(saveRes.status, 201);
    }

    const blockedQ = await fetch(`${prepApi}/interviews/questions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({ roleTitle: "Staff Engineer" }),
    });
    assert.equal(blockedQ.status, 403);
    const blockedQJson = await blockedQ.json();
    assert.equal(blockedQJson.upgradeRequired, true);

    const wsQuota = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${prepWsUrl}?token=${encodeURIComponent(freeToken)}`);
      const msgs = [];
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WS quota test timed out"));
      }, 4000);
      ws.on("message", (raw) => {
        try {
          msgs.push(JSON.parse(raw.toString("utf8")));
        } catch {}
      });
      ws.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, msgs });
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsQuota.code, 4003);
    assert.equal(wsQuota.msgs[0]?.type, "quota.exceeded");

    // Create PrepVoice billing order & test tampered vs valid HMAC signature
    const orderRes = await fetch(`${prepApi}/billing/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        plan: "monthly",
        currency: "USD",
        paymentMethod: "auto",
      }),
    });
    assert.equal(orderRes.status, 200);
    const orderJson = await orderRes.json();
    assert.equal(orderJson.amount, 2242); // $19.00 + 18% GST = $22.42 USD
    assert.equal(orderJson.currency, "USD");
    assert.equal(orderJson.displayCurrency, "USD");
    assert.equal(orderJson.displayAmount, "22.42");
    assert.equal(orderJson.amountFormatted, "$22.42");
    assert.equal(orderJson.label, "PrepVoice Pro Monthly");

    // Also verify INR domestic order supports Netbanking/Wallets/PayLater/UPI/Cards
    const inrOrderRes = await fetch(`${prepApi}/billing/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        plan: "monthly",
        currency: "INR",
        paymentMethod: "auto",
      }),
    });
    assert.equal(inrOrderRes.status, 200);
    const inrOrderJson = await inrOrderRes.json();
    assert.equal(inrOrderJson.currency, "INR");
    assert.ok(inrOrderJson.amount > 10000);
    assert.ok(inrOrderJson.amountFormatted.startsWith("₹"));
    assert.equal(inrOrderJson.isUpiSupported, true);

    const badVerify = await fetch(`${prepApi}/billing/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: "pay_bad_123",
        razorpay_signature: "tampered_sig",
        plan: "monthly",
        paymentMethod: "auto",
      }),
    });
    assert.equal(badVerify.status, 400);

    const paymentId = `pay_valid_${Date.now()}`;
    const validSig = crypto
      .createHmac("sha256", RAZORPAY_CONFIG.keySecret)
      .update(`${orderJson.orderId}|${paymentId}`)
      .digest("hex");

    const okVerify = await fetch(`${prepApi}/billing/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validSig,
        plan: "monthly",
        paymentMethod: "auto",
      }),
    });
    assert.equal(okVerify.status, 200);
    const verifyJson = await okVerify.json();
    assert.equal(verifyJson.currency, "USD");
    assert.equal(verifyJson.amountFormatted, "$22.42");
    assert.equal(verifyJson.taxBreakdown.subtotal, "$19.00");
    assert.equal(verifyJson.user.plan, "pro");
    assert.equal(verifyJson.subscription.plan, "prepvoice_monthly");

    // Verify order & transaction logged strictly in prepvoice_* tables (not resumeai_*)
    const [prepTx] = await pool.query(
      `SELECT id FROM \`${PREPVOICE_TABLES.transactions}\` WHERE user_id = ?`,
      [regJson.user.id]
    );
    const [resumeTx] = await pool.query(
      `SELECT id FROM \`${RESUMEAI_TABLES.transactions}\` WHERE user_id = ?`,
      [regJson.user.id]
    );
    assert.equal(prepTx.length, 1);
    assert.equal(resumeTx.length, 0);

    const unlockedSave = await fetch(`${prepApi}/interviews`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        config: {
          roleTitle: "Unlocked Pro Session",
          companyStyle: "big-tech",
          roundType: "technical",
          difficulty: "pressure",
          durationMinutes: 15,
          interviewerVoice: "elena",
        },
        totalDurationSeconds: 90,
        turns: [
          {
            questionIndex: 0,
            isFollowUp: false,
            question: "Tell me about scale.",
            userAnswer: "We scaled MySQL read replicas globally.",
            evaluation: sampleEvaluation,
          },
        ],
      }),
    });
    assert.equal(unlockedSave.status, 201);
  });
});
