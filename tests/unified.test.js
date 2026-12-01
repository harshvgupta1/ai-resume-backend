import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import WebSocket from "ws";

process.env.NODE_ENV = "test";

import { createApp } from "../src/app.js";
import { pool } from "../src/config/db.js";
import { ensureUnifiedTables } from "../src/config/ensureUnifiedTables.js";
import { attachInterviewSocket } from "../src/ws/interviewSocket.js";

let server;
let rootUrl;
let apiUrl;
let wsUrl;
const testEmail = `unified_test_${Date.now()}@example.com`;
let createdUserId = null;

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
  if (createdUserId) {
    try {
      await pool.query("DELETE FROM subscriptions WHERE user_id = ?", [createdUserId]);
      await pool.query("DELETE FROM interview_sessions WHERE user_id = ?", [createdUserId]);
      await pool.query("DELETE FROM users WHERE id = ?", [createdUserId]);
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

  it("Existing ResumeAI routes (/api/ai/history auth check, /api/payment/exchange-rate) stay healthy", async () => {
    const rateRes = await fetch(`${apiUrl}/payment/exchange-rate`);
    assert.equal(rateRes.status, 200);
    const rateJson = await rateRes.json();
    assert.ok(Number(rateJson.rate) > 40);

    const rateAlias = await fetch(`${apiUrl}/payments/exchange-rate`);
    assert.equal(rateAlias.status, 200);

    const histRes = await fetch(`${apiUrl}/ai/history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(histRes.status, 200);
  });

  it("PrepVoice REST interview pipeline persists & retrieves from MySQL cleanly", async () => {
    const qRes = await fetch(`${apiUrl}/interviews/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
      headers: { "Content-Type": "application/json" },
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

    const getRes = await fetch(`${apiUrl}/interviews/${created.session.id}`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.session.turns.length, 1);

    const delRes = await fetch(`${apiUrl}/interviews/${created.session.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
  });

  it("WebSocket /ws/interview streams live metrics and evaluates turns", async () => {
    const events = [];
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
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
});
