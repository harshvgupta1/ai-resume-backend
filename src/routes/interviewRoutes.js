import { Router } from "express";
import {
  createSessionHandler,
  deleteSessionHandler,
  evaluateTurnHandler,
  generateQuestionsHandler,
  getSessionHandler,
  listSessionsHandler,
} from "../controllers/interviewController.js";
import { authenticateToken } from "../middleware/authMiddleware.js";

const router = Router();

// Strictly require signed-in authentication across all PrepVoice features
router.use(authenticateToken);

router.post("/questions", generateQuestionsHandler);
router.post("/evaluate", evaluateTurnHandler);
router.post("/", createSessionHandler);
router.get("/", listSessionsHandler);
router.get("/:id", getSessionHandler);
router.delete("/:id", deleteSessionHandler);

export default router;
