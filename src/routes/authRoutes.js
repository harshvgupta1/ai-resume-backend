import { Router } from "express";
import {
  googleLogin,
  getMe,
  upgradePlan,
  registerEmail,
  loginEmail,
  demoLogin,
} from "../controllers/authController.js";
import { authenticateToken } from "../middleware/authMiddleware.js";

const router = Router();

// POST /api/auth/google - Authenticate or register with Google OAuth
router.post("/google", googleLogin);

// Unified email/password + Demo auth endpoints (shared `users` table + 24h JWT)
router.post("/register", registerEmail);
router.post("/login", loginEmail);
router.post("/demo", demoLogin);

// GET /api/auth/me - Get current logged-in user session profile
router.get("/me", authenticateToken, getMe);

// POST /api/auth/upgrade - Upgrade user plan (Free -> Pro)
router.post("/upgrade", authenticateToken, upgradePlan);

export default router;
