import OpenAI, { APIConnectionError } from "openai";
import fs, { ReadStream } from "fs";
import path from "path";
import pdfParse from "pdf-parse";
import mammoth from "mammoth";

import User, { IUser } from "../models/User";
import { cvParserInstructions } from "../utils/cvParserInstructions";
import { getQuestionsInstructions } from "../utils/getQuestionsInstructions";
import { AnsweredQuestion } from "../types/AnsweredQuestion";
import { getAnswersInstructions } from "../utils/getAnswersInstructions";
import { questions } from "../utils/questions";
import { Question } from "../types/Question";
import { getAnswerComposerInstructions } from "../utils/getAnswerComposerInstructions";
import { detectUnseenContent } from "../utils/detectUnseenContent";
import { IJobListing } from "../models/JobListing";
import { IMatchRecord } from "../models/MatchRecord";
import { parseModelJson } from "../utils/parseModelJson";
import { hasMeaningfulResume } from "../utils/resumePredicate";

let _openai: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!_openai) _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _openai;
}

// CV parsing deliberately does not use GPT_MODEL: it has a user waiting on the
// upload, so its model and timeout are tuned separately (CV_PARSER_*).
let _cvOpenai: OpenAI | null = null;
function getCvOpenAI(): OpenAI {
  if (!_cvOpenai) {
    _cvOpenai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 });
  }
  return _cvOpenai;
}

export const findUserByEmail = async (email: string) => {
  return User.findOne({ email });
};

export const getUserNameById = async (id: string) => {
  const user = await User.findOne({ _id: id });

  if (user) {
    return user.name || user.email;
  }

  return "-";
};

const MAX_TOKENS = 80000;

export const MIN_RESUME_TEXT_CHARS = 200;

export type CvParseErrorCode = "unreadable" | "invalid_output" | "transient" | "unsupported_type";

export class CvParseError extends Error {
  constructor(public code: CvParseErrorCode, public cause?: unknown) {
    super(`CV parse failed: ${code}`);
    this.name = "CvParseError";
  }
}

const CV_RETRY_BACKOFF_MS = 500;
const CV_PARSER_DEFAULT_TIMEOUT_MS = 40_000;

const cvParserTimeoutMs = (): number => {
  const value = Number(process.env.CV_PARSER_TIMEOUT_MS);
  return Number.isInteger(value) && value > 0 ? value : CV_PARSER_DEFAULT_TIMEOUT_MS;
};

const sniffFileKind = (data: Buffer): "pdf" | "docx" | null => {
  if (data.subarray(0, 4).toString("latin1") === "%PDF") return "pdf";
  if (data.length >= 2 && data[0] === 0x50 && data[1] === 0x4b) return "docx";
  return null;
};

const extractCvText = async (filePath: string): Promise<string> => {
  try {
    const fileData = fs.readFileSync(filePath);
    const kind = sniffFileKind(fileData);
    if (kind === null) throw new CvParseError("unsupported_type");
    if (kind === "pdf") {
      // Given a Node Buffer, pdf-parse's old pdf.js intermittently rejects small files with
      // "bad XRef entry" (pooled or not), so pass a plain Uint8Array copy instead.
      const parsed = await pdfParse(new Uint8Array(fileData) as Buffer);
      return parsed.text ?? "";
    }
    if (kind === "docx") {
      const result = await mammoth.extractRawText({ path: filePath });
      return result.value ?? "";
    }
    return "";
  } catch (e) {
    if (e instanceof CvParseError) throw e;
    console.error("Error extracting CV text:", e);
    throw new CvParseError("unreadable", e);
  }
};

type OpenAIErrorLike = { status?: unknown; name?: unknown; code?: unknown };

const isTransientOpenAIError = (e: unknown): boolean => {
  const err = (e ?? {}) as OpenAIErrorLike;
  if (typeof err.status === "number") {
    return err.status === 429 || err.status >= 500;
  }
  // Real SDK connection/timeout errors have name "Error" and no code
  if (typeof APIConnectionError === "function" && e instanceof APIConnectionError) {
    return true;
  }
  const ctorName = (e as object | null | undefined)?.constructor?.name;
  if (ctorName === "APIConnectionError" || ctorName === "APIConnectionTimeoutError") {
    return true;
  }
  const name = typeof err.name === "string" ? err.name : "";
  const code = typeof err.code === "string" ? err.code : "";
  return (
    name.includes("APIConnection") ||
    /timeout/i.test(name) ||
    ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code)
  );
};

const callCvParserModel = async (text: string) => {
  const model = process.env.CV_PARSER_MODEL || "gpt-5-mini";
  // Other reasoning models (o-series, gpt-5.1+) reject "minimal" with a 400
  const supportsMinimalEffort = /^gpt-5(-mini|-nano)?(-\d{4}-\d{2}-\d{2})?$/.test(model);
  const attempt = () =>
    getCvOpenAI().chat.completions.create(
      {
        model,
        ...(supportsMinimalEffort ? { reasoning_effort: "minimal" as const } : {}),
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: cvParserInstructions },
          {
            role: "user",
            content: `Here's my resume:\n\n${text}\n\nPlease parse it into the expected JSON structure.`,
          },
        ],
      },
      { timeout: cvParserTimeoutMs() }
    );

  try {
    return await attempt();
  } catch (first) {
    if (!isTransientOpenAIError(first)) throw first;
    console.error("Transient OpenAI error parsing CV, retrying once:", first);
    await new Promise((resolve) => setTimeout(resolve, CV_RETRY_BACKOFF_MS));
    try {
      return await attempt();
    } catch (second) {
      if (!isTransientOpenAIError(second)) throw second;
      console.error("OpenAI error persisted after retry:", second);
      throw new CvParseError("transient", second);
    }
  }
};

export const parseUserCV = async (uploadedFilePath: string) => {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not configured");
  }

  const rawText = await extractCvText(uploadedFilePath);
  if (rawText.trim().length < MIN_RESUME_TEXT_CHARS) {
    throw new CvParseError("unreadable");
  }

  const truncatedText =
    rawText.length > MAX_TOKENS
      ? rawText.slice(0, MAX_TOKENS) + "\n\n[TRUNCATED]"
      : rawText;

  const response = await callCvParserModel(truncatedText);

  const rawOutput = response.choices?.[0]?.message?.content;
  if (!rawOutput) throw new CvParseError("invalid_output");

  const match = rawOutput.match(/\{[\s\S]*\}/);
  if (!match) throw new CvParseError("invalid_output");

  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    throw new CvParseError("invalid_output");
  }

  if (!parsed || typeof parsed !== "object" || !hasMeaningfulResume(parsed.resume)) {
    throw new CvParseError("invalid_output");
  }

  return parsed;
};

const MAX_QNA_WRITE_ATTEMPTS = 10;

type QnaMutation = (qna: AnsweredQuestion[]) => AnsweredQuestion[] | null;

const promptUserData = (user: IUser) => {
  const partialUserData = user.toObject();
  delete partialUserData._id;
  delete partialUserData.__v;
  delete partialUserData.password;
  delete partialUserData.createdAt;
  delete partialUserData.updatedAt;
  delete partialUserData.isVerified;
  delete partialUserData.qna;
  delete partialUserData.qnaVersion;
  return partialUserData;
};

export const updateUserQna = async (
  userId: IUser["_id"],
  mutate: QnaMutation
): Promise<boolean> => {
  for (let attempt = 0; attempt < MAX_QNA_WRITE_ATTEMPTS; attempt++) {
    const current = await User.findById(userId).select("qna qnaVersion").lean();
    if (!current) throw new Error("User not found");

    const version = current.qnaVersion ?? 0;
    const next = mutate(current.qna || []);
    if (!next) return true;

    const result = await User.updateOne(
      {
        _id: userId,
        qnaVersion: version === 0 ? { $in: [0, null] } : version,
      },
      { $set: { qna: next, qnaVersion: version + 1 } }
    );
    if (result.matchedCount > 0) return true;
  }
  throw new Error("Could not save Q&A changes, please try again");
};

export const resetUserQna = async (userId: IUser["_id"]) => {
  await User.updateOne({ _id: userId }, [
    {
      $set: {
        qna: [],
        qnaVersion: { $add: [{ $ifNull: ["$qnaVersion", 0] }, 1] },
      },
    },
  ]);
};

export const isKnownQuestionId = (user: IUser, questionId: string) =>
  questions.some((q) => q.id === questionId) ||
  (user.qna || []).some((row) => row.questionId === questionId);

export const getAIQuestion = async (user: IUser) => {
  const answers = user.qna || [];
  const pendingQuestions = questions.filter(
    (question: Question) =>
      !answers.some((answer) => answer.questionId === question.id)
  );

  if (pendingQuestions.length === 0) {
    return JSON.stringify({
      questionId: null,
      question: "You've answered everything we have.",
    });
  }

  try {
    const response = await getOpenAI().chat.completions.create({
      model: process.env.GPT_MODEL || "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: getQuestionsInstructions(
            promptUserData(user),
            answers,
            pendingQuestions
          ),
        },
      ],
    });

    const content = response.choices?.[0]?.message?.content;

    let parsed: { questionId?: unknown; question?: unknown } | null = null;
    if (content) {
      const raw = parseModelJson(content);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as { questionId?: unknown; question?: unknown };
      }
    }
    const chosen = pendingQuestions.find((q) => q.id === parsed?.questionId);
    const pick = chosen ?? pendingQuestions[0];
    const text =
      chosen && typeof parsed?.question === "string" && parsed.question.trim()
        ? parsed.question
        : pick.question;

    return JSON.stringify({ questionId: pick.id, question: text });
  } catch (e) {
    console.error("Error generating AI question:", e);
    return JSON.stringify({
      questionId: pendingQuestions[0].id,
      question: pendingQuestions[0].question,
    });
  }
};

const rephraseAnswer = async (
  user: IUser,
  answer: AnsweredQuestion
): Promise<string> => {
  try {
    const response = await getOpenAI().chat.completions.create({
      model: process.env.GPT_MODEL || "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: getAnswersInstructions(
            answer,
            questions.find((q) => q.id === answer.questionId),
            promptUserData(user)
          ),
        },
      ],
    });

    const result = response.choices?.[0]?.message?.content;
    if (!result) return answer.answer;

    const parsed = parseModelJson(result);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const match = items.find(
      (item) => item && item.questionId === answer.questionId
    );
    const rephrased = match?.rephrasedAnswer;

    return typeof rephrased === "string" && rephrased.trim()
      ? rephrased
      : answer.answer;
  } catch (e) {
    console.error("Error rephrasing answer:", e);
    return answer.answer;
  }
};

export const answerQuestion = async (user: IUser, answer: AnsweredQuestion) => {
  const finalAnswer = await rephraseAnswer(user, answer);
  const row: AnsweredQuestion = {
    questionId: answer.questionId,
    answer: finalAnswer,
    mode: answer.mode,
    skipped: false,
  };

  return updateUserQna(user._id, (qna) => {
    const index = qna.findIndex((r) => r.questionId === row.questionId);
    if (index < 0) return [...qna, row];
    const next = [...qna];
    next[index] = row;
    return next;
  });
};

export const parseAudioAnswer = async (audioBuffer: ReadStream) => {

  try {
    const response = await getOpenAI().audio.transcriptions.create({
      file: audioBuffer,
      model: "whisper-1",
      response_format: "text",
    });

    if (!response) {
      console.error("Empty response from OpenAI");
      return null;
    }

    return response;
  } catch (e) {
    console.error("Error parsing audio answer:", e);
    return null;
  }
};

export const getUserQnA = async (user: IUser) => {
  const answers = user.qna || [];
  const answeredQuestions: (Question & Omit<AnsweredQuestion, "questionId">)[] =
    answers.map((item) => {
      const question = questions.find(
        (q) => q.id === item.questionId
      ) as Question;

      return {
        ...question,
        answer: item.answer,
        mode: item.mode,
      };
    });

  return answeredQuestions;
};

export const getUserQnAForClient = async (user: IUser) =>
  (user.qna || []).map((item) => {
    const question = questions.find((q) => q.id === item.questionId);

    return {
      id: item.questionId,
      questionId: item.questionId,
      question: question?.question ?? "Earlier question",
      category: question?.category ?? "Other",
      answer: item.answer,
      mode: item.mode,
      skipped: !!item.skipped,
      stale: !question,
    };
  });

export const skipQuestion = async (user: IUser, questionId: string) => {
  const skippedQuestion: AnsweredQuestion = {
    questionId,
    answer: "",
    mode: "text",
    skipped: true,
  };

  // we don't do anything if the question already has a row
  return updateUserQna(user._id, (qna) =>
    qna.some((row) => row.questionId === questionId)
      ? null
      : [...qna, skippedQuestion]
  );
};

export const getAnswerForQuestion = async (
  user: IUser,
  question: string,
  jobResult?: IJobListing | null,
  matchRecord?: IMatchRecord | null,
  customInstructions?: string,
  unseenContentNotes?: string
) => {
  const answeredQuestions = await getUserQnA(user);
  const partialUserData = user.toObject();
  delete partialUserData._id;
  delete partialUserData.__v;
  delete partialUserData.password;
  delete partialUserData.createdAt;
  delete partialUserData.updatedAt;
  delete partialUserData.isVerified;
  delete partialUserData.qna;

  let jobDetails = null;

  if (jobResult) {
    jobDetails = jobResult.toObject();
    delete jobDetails._id;
    delete jobDetails.__v;
    delete jobDetails.createdAt;
    delete jobDetails.updatedAt;
  }

  // Build matchQnAHistory from the trusted matchRecord object passed in
  let matchQnAHistory: Array<{ question: string; answer: string }> = [];
  if (matchRecord && matchRecord.qna && matchRecord.qna.length > 0) {
    // Answers to questions about content we never saw may be invented
    const sortedQnA = matchRecord.qna
      .filter((qa) => !detectUnseenContent(qa.question))
      .sort((a, b) => {
        const dateA = a.createdAt || new Date(0);
        const dateB = b.createdAt || new Date(0);
        return dateB.getTime() - dateA.getTime();
      })
      .slice(0, 10);

    matchQnAHistory = sortedQnA.map((qa) => ({
      question: qa.question,
      answer: qa.answer,
    }));
  }


  try {
    const response = await getOpenAI().chat.completions.create({
      model: process.env.GPT_MODEL || "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: getAnswerComposerInstructions(
            answeredQuestions,
            partialUserData,
            jobResult,
            matchQnAHistory,
            customInstructions,
            unseenContentNotes
          ),
        },
        {
          role: "user",
          content: `Here's a new question:\n\n${question}\n\nPlease generate an answer that matches the tone and style of the user's past answers.${
            matchQnAHistory.length > 0
              ? "\n\nIMPORTANT: This question may be related to previous questions asked for this same job application. Review the previous Q&A history below to ensure consistency and avoid repetition. If the question is similar to a previous one, you can reference or build upon the previous answer while still directly addressing the new question."
              : ""
          }`,
        },
      ],
    });

    const result = response.choices?.[0]?.message?.content;

    if (!result) throw new Error("Empty response from OpenAI");

    return result;
  } catch (e) {
    console.error("Error generating answer for question:", e);
    return null;
  }
};
