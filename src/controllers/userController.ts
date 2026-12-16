import { Request, Response } from "express";
import asyncHandler from "express-async-handler";
import bcrypt from "bcrypt";
import path from "path";
import fs from "fs";
import { tmpdir } from "os";
import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";

import User, { IUser } from "../models/User";
import { captureCvUploadAttempt, captureLifecycleEvent } from "../services/analyticsService";
import Transaction from "../models/Transaction";
import {
  answerQuestion,
  findUserByEmail,
  getAIQuestion,
  getAnswerForQuestion,
  getUserNameById,
  getUserQnAForClient,
  isKnownQuestionId,
  resetUserQna,
  parseAudioAnswer,
  parseUserCV,
  skipQuestion,
} from "../services/userService";
import { generateToken } from "../utils/generateToken";
import { AnsweredQuestion } from "../types/AnsweredQuestion";
import { deleteAllMatches } from "../services/matchingService";
import { deleteSignalsForUser } from "../services/rejectionSignalService";
import MatchRecord from "../models/MatchRecord";
import JobListing, { IJobListing } from "../models/JobListing";
import { hasMeaningfulResume } from "../utils/resumePredicate";
import { detectUnseenContent, isUnseenContentReply } from "../utils/detectUnseenContent";
import { enqueueCompleteRegistration, regEventId, sanitizeMetaClick } from "../utils/metaEvents";
import { resetNoResumeReminderState } from "../utils/resumeState";
import { DEFAULT_MIN_SCORE } from "../constants/matching";
import {
  sendEmailChangeVerificationEmail,
  sendInitialVerificationEmail,
  sendMatchingEnabledEmail,
  sendMatchingDisabledEmail,
  sendAdminUserVerifiedEmail,
  sendPasswordResetEmail,
  sendAdminCvUploadFailureEmail,
  CvUploadFailureDetails,
} from "../services/emailService";

const saltRounds = 10;

// eslint-disable-next-line no-control-regex -- intentional: strip ASCII control chars (0x00-0x1F, 0x7F) from user-supplied attribution strings
const CONTROL_CHARS = new RegExp("[\\u0000-\\u001F\\u007F]", "g");

type AttributionSource = "utm" | "referral" | "direct" | "unknown";
interface AttributionDoc {
  source: AttributionSource;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  referringDomain?: string;
  landingPath?: string;
  firstSeenAt?: Date;
  fbclid?: string;
  fbc?: string;
  fbp?: string;
}

export function sanitizeAttribution(raw: unknown): AttributionDoc | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;

  const r = raw as Record<string, unknown>;

  // Reconstruct field-by-field — never spread raw; never access dangerous keys
  const result: Partial<AttributionDoc> & Pick<AttributionDoc, "source"> = {
    source: "direct",
  };

  const utmFields: Array<[keyof AttributionDoc, string]> = [
    ["utmSource", "utmSource"],
    ["utmMedium", "utmMedium"],
    ["utmCampaign", "utmCampaign"],
    ["utmContent", "utmContent"],
    ["utmTerm", "utmTerm"],
  ];
  for (const [prop, key] of utmFields) {
    const v = r[key];
    if (typeof v === "string") {
      (result as Record<string, unknown>)[prop] = String(v)
        .replace(CONTROL_CHARS, "")
        .slice(0, 200);
    }
  }

  const rd = r["referringDomain"];
  if (typeof rd === "string" && rd) {
    try {
      const url = rd.includes("://") ? new URL(rd) : new URL("https://" + rd);
      result.referringDomain = url.hostname.slice(0, 255);
    } catch {
      // invalid — omit
    }
  }

  const lp = r["landingPath"];
  if (typeof lp === "string" && lp.startsWith("/")) {
    result.landingPath = String(lp)
      .replace(CONTROL_CHARS, "")
      .split("?")[0]
      .split("#")[0]
      .slice(0, 500);
  }

  const fsa = r["firstSeenAt"];
  if (fsa !== undefined && fsa !== null) {
    const d = new Date(fsa as string);
    if (!isNaN(d.getTime())) {
      const now = Date.now();
      const oneYear = 365 * 24 * 60 * 60 * 1000;
      const fiveMin = 5 * 60 * 1000;
      if (d.getTime() >= now - oneYear && d.getTime() <= now + fiveMin) {
        result.firstSeenAt = d;
      }
    }
  }

  Object.assign(result, sanitizeMetaClick(r));

  // Derive source server-side (do not trust client)
  const hasUtm = !!(
    result.utmSource ??
    result.utmMedium ??
    result.utmCampaign ??
    result.utmContent ??
    result.utmTerm
  );
  if (hasUtm) {
    result.source = "utm";
  } else if (result.referringDomain) {
    result.source = "referral";
  } else {
    result.source = "direct";
  }

  // Return undefined if nothing valid was extracted beyond source
  const hasData = Object.keys(result).some((k) => k !== "source");
  if (!hasData) return undefined;

  return result as AttributionDoc;
}

const validateStringArray = (fieldName: string, value: unknown) => {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings`);
  }

  const allStrings = value.every((item) => typeof item === "string");
  if (!allStrings) {
    throw new Error(`${fieldName} must be an array of strings`);
  }
};

export const authenticateUser = asyncHandler(
  async (req: Request, res: Response) => {
    const { password } = req.body;
    let { email } = req.body;

    if (
      !email ||
      !password ||
      email.trim() === "" ||
      password.trim() === "" ||
      password.length < 8
    ) {
      res.status(400);
      throw new Error("Please provide valid email and password");
    }

    email = email.trim().toLowerCase();

    // we find user by email to see if one exists
    let user = await findUserByEmail(email);
    let isNewUser = false;
    const encryptedPassword = await bcrypt.hash(password, saltRounds);

    if (!user) {
      // Block email addresses with + pattern to prevent signup credit abuse
      // (e.g., user+test@gmail.com, user+1@gmail.com all deliver to user@gmail.com)
      const localPart = email.split("@")[0];
      if (localPart.includes("+")) {
        res.status(400);
        throw new Error("Email addresses with '+' are not allowed. Please use your primary email address.");
      }

      // we create the user with $2 welcome bonus
      const WELCOME_BONUS = 2;

      // Generate verification token for new users
      const verificationToken = crypto.randomBytes(32).toString("hex");
      const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h

      // Sanitize attribution — fail-open: user is created even if this throws
      let sanitizedAttribution: AttributionDoc | undefined;
      try {
        sanitizedAttribution = sanitizeAttribution(req.body.attribution);
      } catch {
        // omit attribution on any error
      }

      // Meta click ids travel in their own request key (not the first-touch blob)
      const metaClick = sanitizeMetaClick(req.body.metaClick);
      if (metaClick) {
        sanitizedAttribution = {
          source: "direct",
          ...sanitizedAttribution,
          ...metaClick,
        };
      }

      const createPayload: Record<string, unknown> = {
        email,
        password: encryptedPassword,
        lastLoginAt: new Date(),
        walletBalance: WELCOME_BONUS,
        emailVerificationToken: verificationToken,
        emailVerificationExpires: verificationExpires,
        isVerified: false,
      };
      if (sanitizedAttribution !== undefined) {
        createPayload.attribution = sanitizedAttribution;
      }

      user = await User.create(createPayload);

      // Create a transaction record for the welcome bonus
      await Transaction.create({
        userId: user._id,
        type: "credit",
        amount: WELCOME_BONUS,
        description: "Welcome bonus - free credits to get started",
        status: "completed",
        metadata: {
          type: "welcome_bonus",
        },
      });

      isNewUser = true;
      await enqueueCompleteRegistration(user, { ip: req.ip, ua: req.get("user-agent") });
      // Send verification email to new user. Signup still succeeds if this fails.
      const emailSent = await sendInitialVerificationEmail(user.email, verificationToken);
      if (!emailSent) {
        console.error(`[SIGNUP] Initial verification email was not sent for user ${user.id}`);
      }
    } else {
      // we check if the password is correct
      const isMatch = await bcrypt.compare(password, user.password);

      if (!isMatch) {
        res.status(401);
        throw new Error("Invalid email or password");
      }

      // Update last login timestamp
      user.lastLoginAt = new Date();
      await user.save();
    }

    // we generate a token
    const token = generateToken(user.id);

    res.status(200).json({
      id: user.id,
      token: token,
      isNewUser,
      ...(isNewUser ? { metaEventId: regEventId(user._id) } : {}),
    });
  }
);

// @desc    Get user's name
// @route   GET /api/users/username
// @access  Private
export const getUserName = asyncHandler(async (req: Request, res: Response) => {
  const username = await getUserNameById(req.user!.id);

  res.status(200).json({
    username,
  });
});

// @desc    Get active user count
// @route   GET /api/users/active-count
// @access  Private
export const getActiveUserCount = asyncHandler(
  async (req: Request, res: Response) => {
    const activeUserCount = await User.countDocuments({ isVerified: true });

    res.status(200).json({
      activeUserCount,
    });
  }
);

const CV_ALERT_WINDOW_MS = 60 * 60 * 1000;
// Best-effort limit of one owner alert per user per hour; resets on restart.
// An entry is reserved while sending and dropped again if the send fails.
const lastCvAlertAt = new Map<string, number>();

// Fire-and-forget: must never affect the upload response or touch the user document
const alertCvUploadFailure = (
  details: Omit<CvUploadFailureDetails, "errorClass" | "errorMessage">,
  error: unknown
): void => {
  const now = Date.now();
  for (const [userId, sentAt] of lastCvAlertAt) {
    if (now - sentAt >= CV_ALERT_WINDOW_MS) lastCvAlertAt.delete(userId);
  }
  if (lastCvAlertAt.has(details.userId)) return;
  lastCvAlertAt.set(details.userId, now);

  const send = async () => {
    // OpenAI SDK errors have name "Error", so report the constructor name
    const errorClass = (error as object | null | undefined)?.constructor?.name ?? typeof error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const sent = await sendAdminCvUploadFailureEmail({ ...details, errorClass, errorMessage });
    if (!sent) lastCvAlertAt.delete(details.userId);
  };
  void send().catch((e: unknown) => {
    lastCvAlertAt.delete(details.userId);
    console.error("[CV-UPLOAD] admin alert failed", e);
  });
};

// @desc    Update user's CV - will be parsed by AI
// @route   POST /api/users/cv
// @access  Private
export const updateUserCV = asyncHandler(
  async (req: Request, res: Response) => {
    // Check if file exists in the request
    if (!req.file) {
      captureCvUploadAttempt(req.user!.id, { outcome: "missing_file", reason: "missing_file", retryable: false });
      res.status(400);
      throw new Error("Please upload a file");
    }

    const userId = req.user!.id;
    const file = req.file;
    const fileExt = path.extname(file.originalname || "").toLowerCase().replace(".", "");
    const fileType = fileExt || "unknown";

    const failParse = (
      code: "unreadable" | "invalid_output" | "transient" | "unsupported_type",
      error?: unknown
    ) => {
      const retryable = code === "transient";
      captureCvUploadAttempt(userId, { outcome: code, reason: code, retryable, fileType });
      if (code === "transient" || code === "invalid_output") {
        alertCvUploadFailure(
          { userId, userEmail: req.user!.email, outcome: code, fileType },
          (error as { cause?: unknown } | undefined)?.cause ?? error
        );
      }
      if (code === "unsupported_type") {
        res.status(400).json({
          success: false,
          code,
          retryable: false,
          message: "Please upload a PDF or Word document.",
        });
      } else if (retryable) {
        res.status(503).json({
          success: false,
          code,
          retryable: true,
          message: "We hit a temporary problem reading your CV. Please try again in a moment.",
        });
      } else {
        res.status(422).json({
          success: false,
          code,
          retryable: false,
          message:
            "We couldn't read a resume from that file. If it's a scanned image, upload a text-based PDF or DOCX, or fill in the quick profile.",
        });
      }
    };

    let filePath: string | undefined;
    try {
      const uploadDir = path.join(__dirname, "../../uploads/cvs");

      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }

      const fileExtension = path.extname(file.originalname || "");
      const fileName = `${userId}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${fileExtension}`;
      filePath = path.join(uploadDir, fileName);
      fs.writeFileSync(filePath, file.buffer);

      let parsedCV: Awaited<ReturnType<typeof parseUserCV>> | null;
      try {
        parsedCV = await parseUserCV(filePath);
      } catch (e) {
        const code = (e as { name?: unknown; code?: unknown } | null)?.code;
        if (
          (e as { name?: unknown } | null)?.name === "CvParseError" &&
          (code === "unreadable" ||
            code === "invalid_output" ||
            code === "transient" ||
            code === "unsupported_type")
        ) {
          failParse(code, e);
          return;
        }
        throw e;
      }

      if (!parsedCV || !hasMeaningfulResume(parsedCV.resume)) {
        failParse("unreadable");
        return;
      }

      const parsed = parsedCV.preferences ?? {};
      const ALLOWED = [
        "jobTypes",
        "location",
        "remoteOnly",
        "minSalary",
        "industries",
      ] as const;
      const setOps: Record<string, unknown> = {
        name: parsedCV.name,
        resume: parsedCV.resume,
      };
      for (const key of ALLOWED) {
        if (parsed[key] !== undefined) {
          setOps[`preferences.${key}`] = parsed[key];
        }
      }
      const updatedUser = await User.findByIdAndUpdate(
        userId,
        { $set: setOps },
        { new: true }
      );

      if (!updatedUser) {
        res.status(404);
        throw new Error("User not found");
      }

      try {
        await resetNoResumeReminderState(userId);
      } catch (resetError) {
        console.error("[CV-UPLOAD] reminder reset failed after CV saved", resetError);
      }

      captureCvUploadAttempt(userId, { outcome: "ok", reason: "ok", retryable: false, fileType });
      res.status(200).json({
        success: true,
        message: "CV uploaded successfully",
      });
    } catch (error) {
      console.error("Error saving CV:", error);
      captureCvUploadAttempt(userId, { outcome: "server_error", reason: "server_error", retryable: false, fileType });
      alertCvUploadFailure(
        { userId, userEmail: req.user!.email, outcome: "server_error", fileType },
        error
      );
      res.status(500);
      throw new Error("Error saving CV");
    } finally {
      if (filePath) {
        try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* best-effort cleanup */ }
      }
    }
  }
);

// @desc    Get AI-generated question for user
// @route   GET /api/users/question
// @access  Private
export const getQuestion = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user!.id;

  const user = await User.findById(userId);

  if (!user) {
    res.status(404);
    throw new Error("User not found");
  }

  const question = await getAIQuestion(user);

  res.status(200).json({
    question,
  });
});

// @desc    Set user's answer to a question
// @route   POST /api/users/answer
// @access  Private
export const setUserAnswer = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { answer } = req.body;

    if (
      !answer ||
      answer.answer.trim() === "" ||
      !answer.questionId ||
      answer.questionId.trim() === "" ||
      !answer.mode ||
      (answer.mode !== "text" && answer.mode !== "voice")
    ) {
      res.status(400);
      throw new Error("Please provide a valid answer");
    }

    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    if (!isKnownQuestionId(user, answer.questionId)) {
      res.status(400);
      throw new Error("Unknown question");
    }

    const response = await answerQuestion(user, answer);

    if (!response) {
      res.status(200).json({
        success: false,
        message: "Invalid answer",
      });

      return;
    }

    res.status(200).json({
      success: true,
      message: "Answer saved successfully",
    });
  }
);

// @desc    Set user's audio answer to a question
// @route   POST /api/users/answer-audio
// @access  Private
export const setAudioAnswer = asyncHandler(
  async (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400);
      throw new Error("No audio captured");
    }

    const { questionId } = req.body;
    if (!questionId || questionId.trim() === "") {
      res.status(400);
      throw new Error("Please provide a valid question ID");
    }

    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    if (!isKnownQuestionId(user, questionId)) {
      res.status(400);
      throw new Error("Unknown question");
    }

    const file = req.file;
    const tempFilename = path.join(tmpdir(), `${uuidv4()}.webm`);
    fs.writeFileSync(tempFilename, file.buffer);
    const stream = fs.createReadStream(tempFilename);

    try {
      const transcript = await parseAudioAnswer(stream);
      fs.unlinkSync(tempFilename);

      if (!transcript) {
        res.status(500);
        throw new Error("Error parsing audio answer");
      }

      const parsedAnswer: AnsweredQuestion = {
        questionId,
        answer: transcript,
        mode: "voice",
      };
      const response = await answerQuestion(user, parsedAnswer);

      if (!response) {
        res.status(200).json({
          success: false,
          message: "Invalid answer",
        });

        return;
      }

      res.status(200).json({
        success: true,
        message: "Answer saved successfully",
      });
    } catch (error) {
      console.error("Error parsing audio answer:", error);
      res.status(500);
      throw new Error("Error parsing audio answer");
    }
  }
);

// @desc    Get answered questions
// @route   GET /api/users/answered-questions
// @access  Private
export const getAnsweredQuestions = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const user = await User.findById(userId);
    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    const answeredQuestions = await getUserQnAForClient(user);

    res.status(200).json({
      answeredQuestions,
    });
  }
);

export const setSkippedQuestion = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { questionId } = req.body;

    if (!questionId || questionId.trim() === "") {
      res.status(400);
      throw new Error("Please provide a valid question ID");
    }

    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    try {
      await skipQuestion(user, questionId);
      res.status(200).json({
        success: true,
        message: "Question skipped successfully",
      });
    } catch (e) {
      console.error("Error skipping question:", e);
      res.status(500);
      throw new Error("Error skipping question");
    }
  }
);

export const createAnswer = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const {
      question,
      jobResultId,
      customInstructions: rawCustomInstructions,
      regenerate,
      unseenContentNotes: rawUnseenContentNotes,
    } = req.body;

    if (!question || question.trim() === "") {
      res.status(400);
      throw new Error("Please provide a valid question");
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    let jobDetails: IJobListing | null = null;
    let matchRecord: import("../models/MatchRecord").IMatchRecord | null = null;

    if (jobResultId) {
      const found = await MatchRecord.findById(jobResultId);
      if (!found) {
        res.status(404);
        throw new Error("Match record not found");
      }
      if (found.userId.toString() !== userId) {
        res.status(403).json({ success: false, message: "Forbidden" });
        return;
      }
      matchRecord = found;
      jobDetails = (await JobListing.findById(
        found.jobId.toString()
      )) as IJobListing | null;
    }

    // Trim and silently truncate customInstructions to 500 chars
    let sanitizedCustomInstructions: string | undefined;
    if (rawCustomInstructions && typeof rawCustomInstructions === "string") {
      const trimmed = rawCustomInstructions.trim();
      if (trimmed.length > 0) {
        sanitizedCustomInstructions =
          trimmed.length > 500 ? trimmed.slice(0, 500) : trimmed;
      }
    }

    const unseenContentNotes =
      typeof rawUnseenContentNotes === "string"
        ? rawUnseenContentNotes.trim().slice(0, 1000) || undefined
        : undefined;

    const unseen = detectUnseenContent(question);
    const respondUnseenContent = () => {
      const { kind, reference } = unseen ?? {
        kind: "link",
        reference: "the content it mentions",
      };
      res.status(200).json({
        success: false,
        code: "UNSEEN_CONTENT",
        kind,
        reference,
        message: `This question asks you to look at ${reference}, and I can't open links, files or videos. Open it yourself, then add your take and I'll help turn it into an answer.`,
      });
    };

    if (unseen && !unseenContentNotes) {
      respondUnseenContent();
      return;
    }

    try {
      const answer = await getAnswerForQuestion(
        user,
        question,
        jobDetails,
        matchRecord ?? undefined,
        sanitizedCustomInstructions,
        unseenContentNotes
      );

      if (!answer) {
        res.status(200).json({
          success: false,
          message: "Invalid answer",
        });
        return;
      }

      if (isUnseenContentReply(answer)) {
        respondUnseenContent();
        return;
      }

      if (matchRecord) {
        const trimmedQuestion = question.trim();
        if (regenerate === true) {
          // Find the most-recent matching qna entry in-memory, then replace it
          // atomically using arrayFilters keyed on _id.
          // MongoDB auto-generates _id for each subdocument (Mongoose default).
          const matchingEntries = [...(matchRecord.qna ?? [])]
            .filter((q) => q.question === trimmedQuestion)
            .sort((a, b) => {
              const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
              const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
              return dateB - dateA;
            });
          const mostRecent = matchingEntries[0];

          if (mostRecent?._id) {
            await MatchRecord.findByIdAndUpdate(
              matchRecord._id,
              {
                $set: {
                  "qna.$[target].answer": answer,
                  "qna.$[target].createdAt": new Date(),
                },
              },
              {
                arrayFilters: [{ "target._id": mostRecent._id }],
                new: true,
              }
            );
          } else {
            // Fallback: no prior matching entry — append as new
            await MatchRecord.findByIdAndUpdate(matchRecord._id, {
              $push: {
                qna: {
                  question: trimmedQuestion,
                  answer,
                  createdAt: new Date(),
                },
              },
            });
          }
        } else {
          // Default: append
          await MatchRecord.findByIdAndUpdate(matchRecord._id, {
            $push: {
              qna: {
                question: trimmedQuestion,
                answer,
                createdAt: new Date(),
              },
            },
          });
        }
      }

      res.status(200).json({
        success: true,
        answer,
      });
    } catch (e) {
      console.error("Error creating answer:", e);
      res.status(500);
      throw new Error("Error creating answer");
    }
  }
);

// @desc    Get Q&A history for a match
// @route   GET /api/users/match-qna/:matchRecordId
// @access  Private
export const getMatchQnAHistory = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { matchRecordId } = req.params;

    if (!matchRecordId) {
      res.status(400);
      throw new Error("Match record ID is required");
    }

    // Verify the match record belongs to the user
    const matchRecord = await MatchRecord.findById(matchRecordId);

    if (!matchRecord) {
      res.status(404);
      throw new Error("Match record not found");
    }

    if (matchRecord.userId.toString() !== userId) {
      res.status(403);
      throw new Error("Not authorized to access this match record");
    }

    try {
      // Sort Q&A by creation date (newest first) and format for response
      const qnaHistory = (matchRecord.qna || [])
        .sort((a, b) => {
          const dateA = a.createdAt || new Date(0);
          const dateB = b.createdAt || new Date(0);
          return dateB.getTime() - dateA.getTime();
        })
        .map((qa, index) => ({
          _id: `qna-${index}`, // Generate a simple ID for frontend
          question: qa.question,
          answer: qa.answer,
          createdAt: qa.createdAt || matchRecord.createdAt,
          updatedAt: qa.createdAt || matchRecord.updatedAt,
          unseenContent: detectUnseenContent(qa.question) !== null,
        }));

      res.status(200).json({
        success: true,
        qnaHistory,
      });
    } catch (e) {
      console.error("Error fetching Q&A history:", e);
      res.status(500);
      throw new Error("Error fetching Q&A history");
    }
  }
);

// @desc    Update user profile
// @route   PUT /api/users/profile
// @access  Private
export const updateUserProfile = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { resume, socialLinks, phone, name, currentLocation } = req.body;

    // At least one field must be provided
    if (!resume && socialLinks === undefined && phone === undefined && name === undefined && currentLocation === undefined) {
      res.status(400);
      throw new Error("Please provide at least one field to update");
    }

    // Validate resume if provided
    if (resume !== undefined && typeof resume !== "object") {
      res.status(400);
      throw new Error("Please provide valid resume data");
    }

    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    // Update phone if provided
    if (phone !== undefined) {
      if (typeof phone !== "string") {
        res.status(400);
        throw new Error("phone must be a string");
      }
      user.phone = phone;
    }

    // Update name if provided
    if (name !== undefined) {
      if (typeof name !== "string") {
        res.status(400);
        throw new Error("name must be a string");
      }
      user.name = name;
    }

    // Update currentLocation if provided (null or "" to clear)
    if (currentLocation !== undefined) {
      if (currentLocation !== null && typeof currentLocation !== "string") {
        res.status(400);
        throw new Error("currentLocation must be a string or null");
      }
      if (currentLocation === null || currentLocation === "") {
        user.currentLocation = undefined;
      } else {
        const trimmed = (currentLocation as string).trim();
        if (trimmed.length > 100) {
          res.status(400);
          throw new Error("currentLocation must be 100 characters or fewer");
        }
        user.currentLocation = trimmed || undefined;
      }
    }

    // Handle resume updates if provided
    if (resume) {
      // Merge resume updates with existing resume data
      const updatedResume = {
        ...user.resume,
        ...resume,
      };

      // Validate array fields are arrays
      const arrayFields = [
        "skills",
        "experience",
        "education",
        "projects",
        "certifications",
        "languages",
        "achievements",
        "volunteerExperience",
        "interests",
      ];

      for (const field of arrayFields) {
        if (resume[field] !== undefined) {
          if (!Array.isArray(resume[field])) {
            res.status(400);
            throw new Error(`${field} must be an array`);
          }
          updatedResume[field] = resume[field];
        }
      }

      // Validate summary is a string if provided
      if (resume.summary !== undefined && typeof resume.summary !== "string") {
        res.status(400);
        throw new Error("summary must be a string");
      }

      user.resume = updatedResume;
    }

    // Handle socialLinks if provided
    if (socialLinks !== undefined) {
      if (typeof socialLinks !== "object" || socialLinks === null) {
        res.status(400);
        throw new Error("socialLinks must be an object");
      }

      const allowedSocialLinks = ["linkedin", "github", "portfolio", "twitter", "website"];
      const socialLinksKeys = Object.keys(socialLinks);

      for (const key of socialLinksKeys) {
        if (!allowedSocialLinks.includes(key)) {
          res.status(400);
          throw new Error(`Invalid social link key: ${key}`);
        }
        if (socialLinks[key] !== undefined && typeof socialLinks[key] !== "string") {
          res.status(400);
          throw new Error(`${key} must be a string`);
        }
      }

      // Merge social links with existing data
      user.socialLinks = {
        ...user.socialLinks,
        ...socialLinks,
      };
    }

    await user.save();

    if (resume !== undefined && hasMeaningfulResume(user.resume)) {
      await resetNoResumeReminderState(userId);
    }

    res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        currentLocation: user.currentLocation,
        preferences: user.preferences,
        resume: user.resume,
        socialLinks: user.socialLinks,
        createdAt: user.createdAt,
      },
    });
  }
);

// @desc    Get user profile
// @route   GET /api/users/profile
// @access  Private
export const getUserProfile = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    const guideProgress = user.guideProgress || {};
    const progressMap: {
      [pageId: string]: {
        completed: boolean;
        completedAt?: Date;
        skipped: boolean;
        skippedAt?: Date;
      };
    } = {};

    // Convert Map to object if it exists
    if (guideProgress instanceof Map) {
      guideProgress.forEach((value, key) => {
        progressMap[key] = {
          completed: value.completed || false,
          completedAt: value.completedAt,
          skipped: value.skipped || false,
          skippedAt: value.skippedAt,
        };
      });
    } else if (typeof guideProgress === "object") {
      Object.assign(progressMap, guideProgress);
    }

    res.status(200).json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        currentLocation: user.currentLocation,
        preferences: user.preferences,
        resume: user.resume,
        socialLinks: user.socialLinks,
        createdAt: user.createdAt,
        guideProgress: progressMap,
        isVerified: user.isVerified,
        answeredQuestionsCount: user.qna?.filter(q => !q.skipped && q.answer).length || 0,
        skippedQuestionsCount: user.qna?.filter(q => q.skipped).length || 0,
      },
    });
  }
);

// @desc    update password
// @route   PUT /api/users/password
// @access  Private
export const updatePassword = asyncHandler(
  async (req: Request, res: Response) => {
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      res.status(400);
      throw new Error("Please provide both old and new passwords");
    }

    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    const isMatch = await bcrypt.compare(oldPassword, user.password);

    if (!isMatch) {
      res.status(401);
      throw new Error("Old password is incorrect");
    }

    user.password = await bcrypt.hash(newPassword, saltRounds);
    await user.save();

    res.status(200).json({
      message: "Password updated successfully",
    });
  }
);

// @desc    Update minimum match score
// @route   PUT /api/users/update-mini-score
// @access  Private
export const updateMinMatchScore = asyncHandler(
  async (req: Request, res: Response) => {
    const { minScore } = req.body;

    if (minScore < 0 || minScore > 100) {
      res.status(400);
      throw new Error("Please provide a valid score between 0 and 100");
    }

    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    user.preferences.minScore = minScore;
    await user.save();

    res.status(200).json({
      message: "Minimum match score updated successfully",
    });
  }
);

// @desc    Update user preferences (location, remoteOnly, minSalary, jobTypes, industries, minScore)
// @route   PUT /api/users/preferences
// @access  Private
export const updatePreferences = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { location, remoteOnly, minSalary, jobTypes, industries, minScore } =
      req.body;

    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    try {
      if (location !== undefined) {
        validateStringArray("location", location);
        user.preferences.location = location;
      }

      if (remoteOnly !== undefined) {
        if (typeof remoteOnly !== "boolean") {
          res.status(400);
          throw new Error("remoteOnly must be a boolean");
        }
        user.preferences.remoteOnly = remoteOnly;
      }

      if (minSalary !== undefined) {
        const parsedMinSalary = Number(minSalary);
        if (Number.isNaN(parsedMinSalary) || parsedMinSalary < 0) {
          res.status(400);
          throw new Error("minSalary must be a non-negative number");
        }
        user.preferences.minSalary = parsedMinSalary;
      }

      if (jobTypes !== undefined) {
        validateStringArray("jobTypes", jobTypes);
        user.preferences.jobTypes = jobTypes;
      }

      if (industries !== undefined) {
        validateStringArray("industries", industries);
        user.preferences.industries = industries;
      }

      if (minScore !== undefined) {
        const parsedMinScore = Number(minScore);
        if (
          Number.isNaN(parsedMinScore) ||
          parsedMinScore < 0 ||
          parsedMinScore > 100
        ) {
          res.status(400);
          throw new Error("minScore must be between 0 and 100");
        }
        user.preferences.minScore = parsedMinScore;
      }

      if (req.body.matchingEnabled !== undefined) {
        if (typeof req.body.matchingEnabled !== "boolean") {
          res.status(400);
          throw new Error("matchingEnabled must be a boolean");
        }
        const previousMatchingEnabled =
          user.preferences.matchingEnabled ?? true;
        const newMatchingEnabled = req.body.matchingEnabled;

        user.preferences.matchingEnabled = newMatchingEnabled;

        // Send email if matching status changed
        if (previousMatchingEnabled !== newMatchingEnabled) {
          user.matchingDisabledReason = newMatchingEnabled === false ? "user" : undefined;
          await user.save();
          if (newMatchingEnabled) {
            // Matching enabled - send welcome back email
            try {
              await sendMatchingEnabledEmail(user);
            } catch (err) {
              console.error("Failed to send matching enabled email", err);
              // Don't fail the request if email fails
            }
          } else {
            // Matching disabled - send confirmation email
            try {
              await sendMatchingDisabledEmail(user);
            } catch (err) {
              console.error("Failed to send matching disabled email", err);
              // Don't fail the request if email fails
            }
          }
        } else {
          await user.save();
        }
      } else {
        await user.save();
      }

      res.status(200).json({
        message: "Preferences updated successfully",
        preferences: user.preferences,
      });
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error("Invalid preferences payload");
    }
  }
);

// @desc    Request email change (sends verification to new email)
// @route   POST /api/users/email-change/request
// @access  Private
export const requestEmailChange = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { newEmail } = req.body;

    if (!newEmail || typeof newEmail !== "string" || newEmail.trim() === "") {
      res.status(400);
      throw new Error("Please provide a valid new email");
    }

    const normalizedNewEmail = newEmail.trim().toLowerCase();

    // Block email addresses with + pattern to prevent abuse
    const localPart = normalizedNewEmail.split("@")[0];
    if (localPart.includes("+")) {
      res.status(400);
      throw new Error("Email addresses with '+' are not allowed. Please use your primary email address.");
    }

    // Check if another account already uses this email (active or pending).
    // The user's own pendingEmail must not block a retry.
    const existingUser = await User.findOne({
      _id: { $ne: userId },
      $or: [
        { email: normalizedNewEmail },
        { pendingEmail: normalizedNewEmail },
      ],
    });
    if (existingUser) {
      res.status(409);
      throw new Error("Another account already uses this email");
    }

    const user = await User.findById(userId);
    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    if (user.email === normalizedNewEmail) {
      res.status(400);
      throw new Error("This is already your email address");
    }

    // Claim the new state first, only if the token and pending change are still what we read
    // (null also matches an absent field). A failed send keeps the claim; a retry re-claims.
    const claimed = await User.findOneAndUpdate(
      {
        _id: user._id,
        emailVerificationToken: user.emailVerificationToken ?? null,
        pendingEmail: user.pendingEmail ?? null,
      },
      {
        $set: {
          pendingEmail: normalizedNewEmail,
          emailVerificationToken: crypto.randomBytes(32).toString("hex"),
          emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24h
        },
      },
      { new: true }
    );

    if (!claimed) {
      res.status(409);
      throw new Error("Your verification details just changed. Please try again.");
    }

    const emailSent = await sendEmailChangeVerificationEmail(
      claimed.email,
      claimed.pendingEmail as string,
      claimed.emailVerificationToken as string
    );

    if (!emailSent) {
      res.status(500);
      throw new Error("Failed to send the verification email. Please try again later.");
    }

    res.status(200).json({
      message:
        "Verification email sent to the new address. Please verify to complete the change.",
      shouldLogout: true,
    });
  }
);

// @desc    Verify email change (one-time token)
// @route   POST /api/users/email-change/verify
// @access  Public
export const verifyEmailChange = asyncHandler(
  async (req: Request, res: Response) => {
    const { token } = req.body;

    if (!token || typeof token !== "string") {
      res.status(400);
      throw new Error("Verification token is required");
    }

    const user = await User.findOne({
      emailVerificationToken: token,
      emailVerificationExpires: { $gt: new Date() },
    });

    if (!user) {
      res.status(400);
      throw new Error("Invalid or expired verification link");
    }

    const pendingEmail = user.pendingEmail;
    if (!pendingEmail) {
      res.status(400);
      throw new Error("No pending email change found");
    }

    const guard = { _id: user._id, emailVerificationToken: token, pendingEmail };
    const clearPending = {
      $unset: {
        pendingEmail: 1 as const,
        emailVerificationToken: 1 as const,
        emailVerificationExpires: 1 as const,
      },
    };
    const rejectTaken = async (): Promise<never> => {
      // Clear pending fields to prevent reuse, unless a newer request has replaced them
      await User.updateOne(guard, clearPending);
      res.status(409);
      throw new Error("Another account already uses this email");
    };

    // Ensure no other user took this email in the meantime
    const conflict = await User.findOne({
      email: pendingEmail,
      _id: { $ne: user._id },
    });
    if (conflict) {
      return rejectTaken();
    }

    // Apply only if the link and pending change are still what we read.
    // The unique index on email catches an account that took it after the check above.
    let updated: IUser | null;
    try {
      updated = await User.findOneAndUpdate(
        { ...guard, emailVerificationExpires: { $gt: new Date() } },
        { $set: { email: pendingEmail, isVerified: true }, ...clearPending },
        { new: true }
      );
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        return rejectTaken();
      }
      throw error;
    }

    if (!updated) {
      res.status(400);
      throw new Error("Invalid or expired verification link");
    }

    // Send admin notification (non-blocking)
    sendAdminUserVerifiedEmail(updated.email, true).catch((err) => {
      console.error("[EMAIL] Failed to send admin notification:", err);
    });

    res.status(200).json({
      message: "Email updated successfully. Please sign in again.",
      shouldLogout: true,
    });
  }
);

// @desc    Resend initial email verification
// @route   POST /api/users/resend-verification
// @access  Private
export const resendVerificationEmail = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    let user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    if (user.isVerified) {
      res.status(400);
      throw new Error("Email is already verified");
    }

    const now = new Date();
    const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000); // 24h
    const guard = { _id: user._id, isVerified: false };

    // Keep a live token, so links already delivered keep working
    const reuse = (current: IUser) =>
      current.emailVerificationToken
        ? User.findOneAndUpdate(
            {
              ...guard,
              emailVerificationToken: current.emailVerificationToken,
              emailVerificationExpires: { $gt: now },
              $or: [{ pendingEmail: { $exists: false } }, { pendingEmail: null }],
            },
            { $set: { emailVerificationExpires: expires } },
            { new: true }
          )
        : null;
    // New token only when there is none, it has expired, or an email change is pending
    const rotate = () =>
      User.findOneAndUpdate(
        {
          ...guard,
          $or: [
            { emailVerificationToken: { $exists: false } },
            { emailVerificationToken: null },
            { emailVerificationToken: "" },
            { emailVerificationExpires: { $lte: now } },
            { emailVerificationExpires: null },
            { emailVerificationExpires: { $exists: false } },
            { pendingEmail: { $exists: true, $ne: null } },
          ],
        },
        {
          $set: {
            emailVerificationToken: crypto.randomBytes(32).toString("hex"),
            emailVerificationExpires: expires,
          },
          $unset: { pendingEmail: 1 },
        },
        { new: true }
      );

    let claimed = (await reuse(user)) ?? (await rotate());

    if (!claimed) {
      // Another request changed the state between our read and our writes: classify once more
      user = await User.findById(userId);
      if (user?.isVerified) {
        res.status(400);
        throw new Error("Email is already verified");
      }
      claimed = user ? ((await reuse(user)) ?? (await rotate())) : null;
    }

    if (!claimed) {
      res.status(409);
      throw new Error("Your verification details just changed. Please try again.");
    }

    // Only ever email the token the claim returned. No rollback if the send fails:
    // the stored token stays, and the next resend re-sends it.
    const emailSent = await sendInitialVerificationEmail(
      claimed.email,
      claimed.emailVerificationToken as string
    );

    if (!emailSent) {
      res.status(500);
      throw new Error("Failed to send verification email. Please try again later.");
    }

    res.status(200).json({
      message: "Verification email sent. Please check your inbox.",
    });
  }
);

// @desc    Verify initial email (one-time token)
// @route   POST /api/users/verify-email
// @access  Public
export const verifyInitialEmail = asyncHandler(
  async (req: Request, res: Response) => {
    const { token } = req.body;

    if (!token || typeof token !== "string") {
      res.status(400);
      throw new Error("Verification token is required");
    }

    // Match and consume the token in one write - for initial verification, pendingEmail should
    // be null/undefined (email changes have pendingEmail set and use email-change/verify)
    const user = await User.findOneAndUpdate(
      {
        emailVerificationToken: token,
        emailVerificationExpires: { $gt: new Date() },
        $or: [
          { pendingEmail: { $exists: false } },
          { pendingEmail: null },
        ],
      },
      {
        $set: { isVerified: true },
        $unset: { emailVerificationToken: 1, emailVerificationExpires: 1 },
      },
      { new: true }
    );

    if (!user) {
      res.status(400);
      throw new Error("Invalid or expired verification link");
    }

    captureLifecycleEvent(user, "email_verified");

    // Send admin notification (non-blocking)
    sendAdminUserVerifiedEmail(user.email, false).catch((err) => {
      console.error("[EMAIL] Failed to send admin notification:", err);
    });

    res.status(200).json({
      message: "Email verified successfully.",
    });
  }
);

// @desc Resets a user's account to its initial state
// @route POST /api/users/factory-reset
// @access Private
export const factoryResetUserAccount = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    user.resume = {
      skills: [],
      experience: [],
      education: [],
      summary: "",
      certifications: [],
      languages: [],
      projects: [],
      achievements: [],
      volunteerExperience: [],
      interests: [],
    };
    user.preferences = {
      jobTypes: [],
      location: [],
      remoteOnly: false,
      minSalary: 0,
      industries: [],
      minScore: DEFAULT_MIN_SCORE,
      matchingEnabled: true,
    };
    user.skippedJobs = [];
    await user.save();
    await resetUserQna(user._id);
    await deleteAllMatches(userId);
    await deleteSignalsForUser(userId);
    // todo: we should reset any usage metrics in the future if any

    res.status(200).json({
      message: "User account reset successfully",
    });
  }
);

// @desc    Delete user account
// @route   DELETE /api/users/delete
// @access  Private
export const deleteUserAccount = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    await deleteAllMatches(userId);
    await deleteSignalsForUser(userId);
    await User.findByIdAndDelete(userId);

    res.status(200).json({
      message: "User account deleted successfully",
    });
  }
);

// @desc    Search existing skills across all users
// @route   GET /api/users/skills/search?q=query
// @access  Private
export const searchSkills = asyncHandler(
  async (req: Request, res: Response) => {
    const query = req.query.q as string;

    if (!query || query.trim().length < 2) {
      res.status(200).json({ skills: [] });
      return;
    }

    // Escape regex metacharacters in user input
    const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");

    const results = await User.aggregate([
      { $unwind: "$resume.skills" },
      { $match: { "resume.skills": regex } },
      { $group: { _id: "$resume.skills" } },
      { $sort: { _id: 1 } },
      { $limit: 50 },
    ]);

    // Strip rating suffix "(8/10)" in JS and deduplicate
    const seen = new Set<string>();
    const skills: string[] = [];
    for (const r of results as { _id: string }[]) {
      const name = r._id.replace(/\s*\(\d+\/10\)\s*$/, "").trim();
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        skills.push(name);
        if (skills.length === 10) break;
      }
    }
    skills.sort();
    res.status(200).json({ skills });
  }
);

// @desc    Get user guide progress
// @route   GET /api/users/guide-progress
// @access  Private
export const getGuideProgress = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    const guideProgress = user.guideProgress || {};
    const progressMap: {
      [pageId: string]: {
        completed: boolean;
        completedAt?: Date;
        skipped: boolean;
        skippedAt?: Date;
      };
    } = {};

    // Convert Map to object if it exists
    if (guideProgress instanceof Map) {
      guideProgress.forEach((value, key) => {
        progressMap[key] = {
          completed: value.completed || false,
          completedAt: value.completedAt,
          skipped: value.skipped || false,
          skippedAt: value.skippedAt,
        };
      });
    } else if (typeof guideProgress === "object") {
      Object.assign(progressMap, guideProgress);
    }

    res.status(200).json({
      guideProgress: progressMap,
    });
  }
);

// @desc    Update user guide progress
// @route   PUT /api/users/guide-progress
// @access  Private
export const updateGuideProgress = asyncHandler(
  async (req: Request, res: Response) => {
    const { pageId, completed, skipped } = req.body;

    if (!pageId || typeof pageId !== "string") {
      res.status(400);
      throw new Error("Please provide a valid pageId");
    }

    if (completed === undefined && skipped === undefined) {
      res.status(400);
      throw new Error("Please provide either completed or skipped status");
    }

    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    // Initialize guideProgress if it doesn't exist
    if (!user.guideProgress) {
      user.guideProgress = new Map();
    }

    // Get current progress for this page
    const currentProgress = user.guideProgress.get(pageId) || {
      completed: false,
      skipped: false,
    };

    // Update progress
    const updatedProgress = {
      completed:
        completed !== undefined ? completed : currentProgress.completed,
      completedAt:
        completed && !currentProgress.completed
          ? new Date()
          : currentProgress.completedAt,
      skipped: skipped !== undefined ? skipped : currentProgress.skipped,
      skippedAt:
        skipped && !currentProgress.skipped
          ? new Date()
          : currentProgress.skippedAt,
    };

    user.guideProgress.set(pageId, updatedProgress);
    await user.save();

    res.status(200).json({
      message: "Guide progress updated successfully",
      guideProgress: {
        [pageId]: updatedProgress,
      },
    });
  }
);

// @desc    Touch user session (update lastLoginAt)
// @route   POST /api/users/session/touch
// @access  Private
export const touchSession = asyncHandler(
  async (req: Request, res: Response) => {
    await User.updateOne(
      { _id: req.user!.id },
      { $set: { lastLoginAt: new Date() } }
    );
    res.status(204).send();
  }
);

// @desc    Reset user guide progress
// @route   POST /api/users/guide-progress/reset
// @access  Private
export const resetGuideProgress = asyncHandler(
  async (req: Request, res: Response) => {
    const { pageId } = req.body;

    const userId = req.user!.id;
    const user = await User.findById(userId);

    if (!user) {
      res.status(404);
      throw new Error("User not found");
    }

    if (pageId) {
      // Reset specific page
      if (user.guideProgress) {
        user.guideProgress.delete(pageId);
        await user.save();
      }
      res.status(200).json({
        message: `Guide progress reset for page: ${pageId}`,
      });
    } else {
      // Reset all pages
      user.guideProgress = new Map();
      await user.save();
      res.status(200).json({
        message: "All guide progress reset successfully",
      });
    }
  }
);

// @desc    Request password reset (forgot password)
// @route   POST /api/users/forgot-password
// @access  Public
export const requestPasswordReset = asyncHandler(
  async (req: Request, res: Response) => {
    const { email } = req.body;

    if (!email || typeof email !== "string" || email.trim() === "") {
      res.status(400);
      throw new Error("Please provide a valid email address");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await findUserByEmail(normalizedEmail);

    // Always return success to prevent email enumeration attacks
    // Even if user doesn't exist, we pretend we sent the email
    if (user) {
      // Generate a password reset token
      const resetToken = crypto.randomBytes(32).toString("hex");
      const hashedToken = crypto
        .createHash("sha256")
        .update(resetToken)
        .digest("hex");

      // Set token and expiration (1 hour)
      user.passwordResetToken = hashedToken;
      user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
      await user.save();

      // Send password reset email (non-blocking)
      sendPasswordResetEmail(user.email, resetToken).catch((err) => {
        console.error("[PASSWORD_RESET] Failed to send email:", err);
      });
    }

    res.status(200).json({
      message:
        "If an account with that email exists, you will receive a password reset link shortly.",
    });
  }
);

// @desc    Reset password with token
// @route   POST /api/users/reset-password
// @access  Public
export const resetPasswordWithToken = asyncHandler(
  async (req: Request, res: Response) => {
    const { token, newPassword } = req.body;

    if (!token || typeof token !== "string") {
      res.status(400);
      throw new Error("Reset token is required");
    }

    if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
      res.status(400);
      throw new Error("Password must be at least 8 characters long");
    }

    // Hash the token to compare with stored hash
    const hashedToken = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    // Find user with valid token that hasn't expired
    const user = await User.findOne({
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: new Date() },
    });

    if (!user) {
      res.status(400);
      throw new Error("Invalid or expired reset token");
    }

    // Update password and clear reset token fields
    user.password = await bcrypt.hash(newPassword, saltRounds);
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    await user.save();

    res.status(200).json({
      message: "Password reset successfully. You can now log in with your new password.",
    });
  }
);
