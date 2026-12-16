import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import {
  authenticateUser,
  getUserName,
  getActiveUserCount,
  updateUserCV,
  updateUserProfile,
  getQuestion,
  setUserAnswer,
  setAudioAnswer,
  getAnsweredQuestions,
  setSkippedQuestion,
  createAnswer,
  getMatchQnAHistory,
  getUserProfile,
  updatePassword,
  updateMinMatchScore,
  factoryResetUserAccount,
  deleteUserAccount,
  searchSkills,
  updatePreferences,
  requestEmailChange,
  verifyEmailChange,
  resendVerificationEmail,
  verifyInitialEmail,
  getGuideProgress,
  updateGuideProgress,
  resetGuideProgress,
  requestPasswordReset,
  resetPasswordWithToken,
  touchSession,
} from "../controllers/userController";

import { protect } from "../middleware/authMiddleware";
import upload from "../middleware/fileUpload";
import { cvUploadErrorHandler } from "../middleware/cvUploadErrors";
import { qnaLimiter } from "../middleware/qnaRateLimit";
import audioUpload from "../middleware/audioUpload";

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const sensitiveActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const resendVerificationLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 3,
  // A failed send or a conflict must not use up the user's retries
  skipFailedRequests: true,
  // Runs after protect, so requests are counted per user
  keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip ?? ""),
  message: {
    message:
      "You've requested a few verification emails already. Please check your inbox and spam folder, then try again in 10 minutes.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Public routes
router.post("/auth", authLimiter, authenticateUser);
router.post("/forgot-password", requestPasswordReset);
router.post("/reset-password", sensitiveActionLimiter, resetPasswordWithToken);

// Protected routes
router.get("/username", protect, getUserName);
router.get("/active-count", protect, getActiveUserCount);
router.get("/skills/search", protect, searchSkills);
router.put("/profile", protect, updateUserProfile);
router.get("/profile", protect, getUserProfile);
router.post("/cv", protect, upload.single("file"), cvUploadErrorHandler, updateUserCV);
router.get("/question", protect, qnaLimiter, getQuestion);
router.post("/answer", protect, qnaLimiter, setUserAnswer);
router.post(
  "/answer-audio",
  protect,
  qnaLimiter,
  audioUpload.single("file"),
  setAudioAnswer
);
router.get("/answers", protect, getAnsweredQuestions);
router.post("/skip-question", protect, setSkippedQuestion);
router.post("/create-answer", protect, createAnswer);
router.get("/match-qna/:matchRecordId", protect, getMatchQnAHistory);
router.post("/email-change/request", sensitiveActionLimiter, protect, requestEmailChange);
router.post("/email-change/verify", verifyEmailChange);
router.post("/resend-verification", protect, resendVerificationLimiter, resendVerificationEmail);
router.post("/verify-email", verifyInitialEmail);
router.put("/password", protect, updatePassword);
router.put("/update-mini-score", protect, updateMinMatchScore);
router.put("/preferences", protect, updatePreferences);
router.post("/factory-reset", protect, factoryResetUserAccount);
router.delete("/delete", protect, deleteUserAccount);
router.get("/guide-progress", protect, getGuideProgress);
router.put("/guide-progress", protect, updateGuideProgress);
router.post("/guide-progress/reset", protect, resetGuideProgress);
router.post("/session/touch", protect, touchSession);

export default router;
