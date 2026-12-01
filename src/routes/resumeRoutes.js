import { Router } from "express";
import { uploadAndParseResume, getResumeById } from "../controllers/resumeController.js";
import { upload } from "../middleware/upload.js";
import { authenticateToken } from "../middleware/authMiddleware.js";

const router = Router();
router.use(authenticateToken);

// POST /api/resume/upload - Upload PDF and extract text
router.post("/upload", upload.single("resume"), uploadAndParseResume);

// GET /api/resume/:id - Fetch resume metadata
router.get("/:id", getResumeById);

export default router;
