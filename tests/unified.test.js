import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import jwt from "jsonwebtoken";
import WebSocket from "ws";

process.env.NODE_ENV = "test";

import { createApp } from "../src/app.js";
import { pool } from "../src/config/db.js";
import { RAZORPAY_CONFIG } from "../src/config/razorpay.js";
import { ensureUnifiedTables } from "../src/config/ensureUnifiedTables.js";
import { attachInterviewSocket } from "../src/ws/interviewSocket.js";

let server;
let rootUrl;
let apiUrl;
let wsUrl;
const testEmail = `unified_test_${Date.now()}@example.com`;
let createdUserId = null;
const extraCleanupUserIds = [];

before(async () => {
  await ensureUnifiedTables();
  const app = createApp();
  server = http.createServer(app);
  attachInterviewSocket(server);

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      rootUrl = `http://127.0.0.1:${addr.port}`;
      apiUrl = `${rootUrl}/api`;
      wsUrl = `ws://127.0.0.1:${addr.port}/ws/interview`;
      resolve();
    });
  });
});

after(async () => {
  const userIds = [createdUserId, ...extraCleanupUserIds].filter(Boolean);
  for (const uid of userIds) {
    try {
      await pool.query("DELETE FROM transactions WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM payments WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM orders WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM match_analyses WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM resumes WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM subscriptions WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM interview_sessions WHERE user_id = ?", [uid]);
      await pool.query("DELETE FROM users WHERE id = ?", [uid]);
    } catch {}
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

describe("Unified Backend (ResumeAI + PrepVoice)", () => {
  let token = "";

  it("GET /health & /api/health confirm unified backend", async () => {
    const res1 = await fetch(`${rootUrl}/health`);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.status, "ok");
    assert.ok(body1.services.includes("resume-ats"));
    assert.ok(body1.services.includes("prepvoice-ws"));

    const res2 = await fetch(`${apiUrl}/health`);
    assert.equal(res2.status, 200);
  });

  it("Unified MySQL Auth (register, confirmPassword check, login validation, /me, upgrade) works across both apps", async () => {
    const mismatchReg = await fetch(`${apiUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Mismatch User",
        email: `mismatch_${Date.now()}@example.com`,
        password: "PasswordOne1",
        confirmPassword: "PasswordTwo2",
      }),
    });
    assert.equal(mismatchReg.status, 400);

    const reg = await fetch(`${apiUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Unified Test Candidate",
        email: testEmail,
        password: "TestPassword2026",
        confirmPassword: "TestPassword2026",
      }),
    });
    assert.equal(reg.status, 201);
    const regData = await reg.json();
    assert.ok(regData.token);
    assert.equal(regData.user.plan, "free");
    createdUserId = regData.user.id;

    const badLogin = await fetch(`${apiUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testEmail, password: "WrongPassword" }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${apiUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: testEmail, password: "TestPassword2026" }),
    });
    assert.equal(goodLogin.status, 200);
    const loginData = await goodLogin.json();
    token = loginData.token;

    const meRes = await fetch(`${apiUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200);
    const meData = await meRes.json();
    assert.equal(meData.user.email, testEmail);
    assert.equal(meData.user.scansLimit, 3);

    const upgradeRes = await fetch(`${apiUrl}/auth/upgrade`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(upgradeRes.status, 200);
    const upgData = await upgradeRes.json();
    assert.equal(upgData.user.plan, "pro");
    assert.equal(upgData.user.dailyScansLimit, 24);

    // Verify 24-hour JWT expiry enforcement on both protected and optionalAuth endpoints
    const expiredJwt = jwt.sign(
      { id: createdUserId, email: testEmail, name: "Unified Test Candidate" },
      process.env.JWT_SECRET || "ai_resume_super_secret_jwt_key_2026",
      { expiresIn: "-1s" }
    );

    const expiredMe = await fetch(`${apiUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${expiredJwt}` },
    });
    assert.equal(expiredMe.status, 401);
    const expiredMeBody = await expiredMe.json();
    assert.equal(expiredMeBody.sessionExpired, true);

    const expiredInterviews = await fetch(`${apiUrl}/interviews`, {
      headers: { Authorization: `Bearer ${expiredJwt}` },
    });
    assert.equal(expiredInterviews.status, 401);
    const expiredInterviewsBody = await expiredInterviews.json();
    assert.equal(expiredInterviewsBody.sessionExpired, true);
  });

  it("Existing ResumeAI routes (/api/ai/history auth check, /api/payment/exchange-rate) & strict auth guards stay healthy", async () => {
    const rateRes = await fetch(`${apiUrl}/payment/exchange-rate`);
    assert.equal(rateRes.status, 200);
    const rateJson = await rateRes.json();
    assert.ok(Number(rateJson.rate) > 40);

    const rateAlias = await fetch(`${apiUrl}/payments/exchange-rate`);
    assert.equal(rateAlias.status, 200);

    // Unauthenticated requests to protected features must be rejected with 401
    const noAuthList = await fetch(`${apiUrl}/interviews`);
    assert.equal(noAuthList.status, 401);

    const noAuthQ = await fetch(`${apiUrl}/interviews/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roleTitle: "Engineer" }),
    });
    assert.equal(noAuthQ.status, 401);

    const noAuthMatch = await fetch(`${apiUrl}/ai/match`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(noAuthMatch.status, 401);

    const histRes = await fetch(`${apiUrl}/ai/history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(histRes.status, 200);
  });

  it("PrepVoice REST interview pipeline persists & retrieves from MySQL cleanly", async () => {
    const qRes = await fetch(`${apiUrl}/interviews/questions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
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

    const evalRes = await fetch(`${apiUrl}/interviews/evaluate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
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

    const createRes = await fetch(`${apiUrl}/interviews`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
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

    const getRes = await fetch(`${apiUrl}/interviews/${created.session.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.session.turns.length, 1);

    const delRes = await fetch(`${apiUrl}/interviews/${created.session.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
  });

  it("WebSocket /ws/interview rejects unauthenticated clients and streams live metrics cleanly with auth", async () => {
    const unauthClose = await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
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
    assert.equal(unauthClose.msgs[0]?.type, "auth.error");

    const events = [];
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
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

  it("Enforces 3 free uses/month cap across features and unlocks immediately after Pro upgrade", async () => {
    const quotaEmail = `quota_test_${Date.now()}@example.com`;
    const regRes = await fetch(`${apiUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Free Quota Candidate",
        email: quotaEmail,
        password: "Password123!",
      }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    const freeToken = regJson.token;
    extraCleanupUserIds.push(regJson.user.id);
    assert.equal(regJson.user.plan, "free");
    assert.equal(regJson.user.scansLimit, 3);
    assert.equal(regJson.user.freeSessionsLimit, 3);
    assert.equal(regJson.user.freeMonthlyRemaining, 3);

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

    // Use 3 free monthly feature runs
    for (let i = 0; i < 3; i += 1) {
      const saveRes = await fetch(`${apiUrl}/interviews`, {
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

    const meAfter3 = await fetch(`${apiUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${freeToken}` },
    });
    assert.equal(meAfter3.status, 200);
    const meBody = await meAfter3.json();
    assert.equal(meBody.user.scansUsed, 3);
    assert.equal(meBody.user.freeSessionsUsed, 3);
    assert.equal(meBody.user.freeMonthlyRemaining, 0);

    // 4th attempt must fail with 403 upgradeRequired on PrepVoice & ResumeAI routes
    const blockedQuestions = await fetch(`${apiUrl}/interviews/questions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({ roleTitle: "Staff Engineer" }),
    });
    assert.equal(blockedQuestions.status, 403);
    const blockedQJson = await blockedQuestions.json();
    assert.equal(blockedQJson.upgradeRequired, true);

    const blockedSave = await fetch(`${apiUrl}/interviews`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        config: {
          roleTitle: "Blocked 4th Session",
          companyStyle: "startup",
          roundType: "technical",
          difficulty: "standard",
          durationMinutes: 15,
          interviewerVoice: "elena",
        },
        totalDurationSeconds: 30,
        turns: [
          {
            questionIndex: 0,
            isFollowUp: false,
            question: "Should fail",
            userAnswer: "Blocked",
            evaluation: sampleEvaluation,
          },
        ],
      }),
    });
    assert.equal(blockedSave.status, 403);
    const blockedSaveJson = await blockedSave.json();
    assert.equal(blockedSaveJson.upgradeRequired, true);

    const blockedMatch = await fetch(`${apiUrl}/ai/match`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({
        resumeText: "Experienced Node.js engineer.",
        jobDescription: "Looking for Node.js engineer.",
      }),
    });
    assert.equal(blockedMatch.status, 403);
    const blockedMatchJson = await blockedMatch.json();
    assert.equal(blockedMatchJson.upgradeRequired, true);

    // WebSocket must also reject with 4003 quota.exceeded
    const wsQuotaResult = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(freeToken)}`);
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
    assert.equal(wsQuotaResult.code, 4003);
    assert.equal(wsQuotaResult.msgs[0]?.type, "quota.exceeded");
    assert.equal(wsQuotaResult.msgs[0]?.code, "UPGRADE_REQUIRED");

    // Upgrade to Pro and confirm access is unlocked
    const upgradeRes = await fetch(`${apiUrl}/auth/upgrade`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${freeToken}`,
      },
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(upgradeRes.status, 200);
    const upgradeJson = await upgradeRes.json();
    assert.equal(upgradeJson.user.plan, "pro");
    assert.equal(upgradeJson.user.scansLimit, 24);
    assert.equal(upgradeJson.user.freeSessionsLimit, 999);

    const unlockedSave = await fetch(`${apiUrl}/interviews`, {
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

  it("Razorpay /payment/create-order & /payment/verify require valid HMAC signature before upgrading to Pro", async () => {
    const payEmail = `pay_test_${Date.now()}@example.com`;
    const regRes = await fetch(`${apiUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Razorpay Test User",
        email: payEmail,
        password: "Password123!",
      }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    const payToken = regJson.token;
    extraCleanupUserIds.push(regJson.user.id);

    const orderRes = await fetch(`${apiUrl}/payment/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${payToken}`,
      },
      body: JSON.stringify({
        plan: "monthly",
        currency: "USD",
        paymentMethod: "card",
        product: "prepvoice",
      }),
    });
    assert.equal(orderRes.status, 200);
    const orderJson = await orderRes.json();
    assert.ok(orderJson.orderId);
    assert.ok(orderJson.keyId);
    assert.equal(orderJson.amount, 2242); // $19 + 18% GST = $22.42
    assert.equal(orderJson.currency, "USD");
    assert.equal(orderJson.label, "PrepVoice Pro Monthly");

    // Tampered signature must fail and keep user on free tier
    const badVerify = await fetch(`${apiUrl}/payment/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${payToken}`,
      },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: "pay_tampered_123",
        razorpay_signature: "invalid_signature",
        plan: "monthly",
        paymentMethod: "card",
        product: "prepvoice",
      }),
    });
    assert.equal(badVerify.status, 400);

    const meStillFree = await fetch(`${apiUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${payToken}` },
    });
    const freeBody = await meStillFree.json();
    assert.equal(freeBody.user.plan, "free");

    // Valid HMAC-SHA256 signature upgrades user cleanly to Pro
    const paymentId = `pay_valid_${Date.now()}`;
    const validSig = crypto
      .createHmac("sha256", RAZORPAY_CONFIG.keySecret)
      .update(`${orderJson.orderId}|${paymentId}`)
      .digest("hex");

    const okVerify = await fetch(`${apiUrl}/payment/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${payToken}`,
      },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validSig,
        plan: "monthly",
        paymentMethod: "card",
        product: "prepvoice",
      }),
    });
    assert.equal(okVerify.status, 200);
    const verifyJson = await okVerify.json();
    assert.equal(verifyJson.success, true);
    assert.equal(verifyJson.user.plan, "pro");
    assert.equal(verifyJson.user.scansLimit, 24);
    assert.equal(verifyJson.user.freeSessionsLimit, 999);
    assert.equal(verifyJson.subscription.plan, "prepvoice_monthly");
  });
});
