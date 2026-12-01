import { Router } from "express";
import {
  createSessionHandler,
  deleteSessionHandler,
  evaluateTurnHandler,
  generateQuestionsHandler,
  getSessionHandler,
  listSessionsHandler,
} from "../controllers/interviewController.js";
import { optionalAuth } from "../middleware/authMiddleware.js";

const router = Router();

router.post("/questions", optionalAuth, generateQuestionsHandler);
router.post("/evaluate", optionalAuth, evaluateTurnHandler);
router.post("/", optionalAuth, createSessionHandler);
router.get("/", optionalAuth, listSessionsHandler);
router.get("/:id", optionalAuth, getSessionHandler);
router.delete("/:id", optionalAuth, deleteSessionHandler);

export default router;
