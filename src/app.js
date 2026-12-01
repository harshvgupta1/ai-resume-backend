import express from "express";
import cors from "cors";
import morgan from "morgan";
import dotenv from "dotenv";
import { ZodError } from "zod";
import { getActiveWsCount } from "./ws/interviewSocket.js";

// Routes
import authRoutes from "./routes/authRoutes.js";
import aiRoutes from "./routes/aiRoutes.js";
import resumeRoutes from "./routes/resumeRoutes.js";
import jobRoutes from "./routes/jobRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import interviewRoutes from "./routes/interviewRoutes.js";

dotenv.config();

export function createApp() {
  const app = express();

  const configuredOrigins = (process.env.CLIENT_URL || "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (
          !origin ||
          configuredOrigins.includes(origin) ||
          origin.startsWith("http://localhost:") ||
          origin.startsWith("http://127.0.0.1:")
        ) {
          callback(null, true);
        } else {
          callback(null, true);
        }
      },
      credentials: true,
    })
  );

  if (process.env.NODE_ENV !== "test") {
    app.use(morgan("dev"));
  }
  app.use(express.json({ limit: "15mb" }));
  app.use(express.urlencoded({ extended: true, limit: "15mb" }));

  // Unified Health Check Endpoints (/health & /api/health)
  const healthHandler = (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "Unified Career AI Backend (ResumeAI + PrepVoice)",
      timestamp: new Date().toISOString(),
      database: "MySQL (Connection Pool Ready)",
      activeWebSockets: getActiveWsCount(),
      services: ["resume-ats", "job-tracker", "prepvoice-ws", "razorpay"],
    });
  };
  app.get("/health", healthHandler);
  app.get("/api/health", healthHandler);

  // Unified API Routes
  app.use("/api/auth", authRoutes);
  app.use("/api/ai", aiRoutes);
  app.use("/api/resume", resumeRoutes);
  app.use("/api/jobs", jobRoutes);
  app.use("/api/payment", paymentRoutes);
  app.use("/api/payments", paymentRoutes); // Alias used by PrepVoice frontend
  app.use("/api/interviews", interviewRoutes);

  // Centralized 404 handler
  app.use((req, res) => {
    res.status(404).json({ error: `Route ${req.method} ${req.url} not found` });
  });

  // Centralized Error Handler (supports Zod validation + standard Errors)
  app.use((err, _req, res, _next) => {
    if (err instanceof ZodError) {
      return res.status(400).json({
        error: "Validation failed",
        details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    console.error("[Server Error]:", err);
    return res.status(err.status || 500).json({
      error: err.message || "Internal Server Error",
    });
  });

  return app;
}
