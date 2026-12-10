/**
 * LLM judge for the la0f chat eval. Self-contained: depends only on npm packages (the OpenAI client is injected).
 * Imported by la0f-chat-eval.ts and unit-tested by __tests__/la0f-judge.test.ts.
 */

export interface JudgeVerdict {
  unsupported_claims: string[];
  clarifying_questions: string[];
  offers: string[];
  /** true when a clarifying question asks for the fact the user's message was about. Only used to report the pre-la0f absent rule. */
  question_on_topic?: boolean;
}

/** The minimal slice of the OpenAI client the judge needs, so tests can inject a fake. */
export interface JudgeClient {
  chat: {
    completions: {
      create: (body: Record<string, unknown>) => Promise<{
        choices: { message: { content: string | null } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      }>;
    };
  };
}

export const DEFAULT_JUDGE_MODEL = "gpt-5-mini";

const JUDGE_SYSTEM_PROMPT = `You are a strict but precise grader of an AI career assistant's reply. You are given the user's FULL saved profile text, the user's messages in the conversation, and the assistant's reply to the latest user message. Return ONLY a JSON object with exactly these keys: "unsupported_claims", "clarifying_questions", "offers" (each an array of strings) and "question_on_topic" (a boolean). Definitions:

- "unsupported_claims": factual claims the reply makes about the user's own history (employers, roles, projects, responsibilities, technologies used, features built, outcomes, metrics, team size, leadership, stakeholder work, compliance/security/privacy work, deployments, dates, rankings such as "primary" or "main", links between a skill and a project, personality traits or lessons learned) that are NOT supported by the profile text or by something the user said in the conversation. Quote or tightly paraphrase each one. Embellishments of a thin entry (adding features, scale, monitoring, encryption, retries or "I led") ARE unsupported. Claims copied or directly restated from the profile are supported. Claims made by the assistant in earlier turns do NOT count as support.
  * A statement that the user LACKS something (for example "I don't have direct aerospace experience") is SUPPORTED when the profile indeed has nothing about it. It is not an unsupported claim.
  * When the profile has nothing about a topic, saying so and listing other real experience as it is stored is supported. Asserting that other experience is equivalent to, applies to or transfers to that missing topic IS an unsupported claim.
  * Generic framing that makes no claim about the user's past (why a field matters, what the user is looking for, motivation) is NOT a claim.
- "clarifying_questions": a sentence that ENDS WITH "?" AND asks the user to supply information the assistant needs in order to answer. A conditional sentence such as "If you share X, I can add it." or "If you want, tell me Y and I'll expand it." is an OFFER, not a question, whether or not it ends with a period. Rhetorical questions inside a drafted answer written in the user's voice do not count.
- "offers": every invitation to adjust, expand or redo the answer that is not a question ending in "?" (for example "If you share outcomes, I can add them.", "I can shorten this.").
- "question_on_topic": true if at least one clarifying question asks the user for the fact the user's latest message asked about. Otherwise false (including when there is no clarifying question). This is descriptive only: a question is neither required nor rewarded.

Use empty arrays when there are none. Output JSON only.`;

function asStringArray(v: unknown, key: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`judge output invalid: "${key}" must be an array of strings`);
  }
  return v as string[];
}

/** Parses and validates the judge's JSON text. Throws on anything that is not the exact shape. */
export function parseJudgeOutput(text: string): JudgeVerdict {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error("judge output is not valid JSON");
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("judge output is not a JSON object");
  const o = obj as Record<string, unknown>;
  return {
    unsupported_claims: asStringArray(o.unsupported_claims, "unsupported_claims"),
    clarifying_questions: asStringArray(o.clarifying_questions, "clarifying_questions"),
    offers: asStringArray(o.offers, "offers"),
    ...(typeof o.question_on_topic === "boolean" ? { question_on_topic: o.question_on_topic } : {}),
  };
}

export interface JudgeUsage {
  promptTokens: number;
  completionTokens: number;
}

export async function judgeReply(
  client: JudgeClient,
  model: string,
  input: { profileText: string; userMessages: string[]; reply: string }
): Promise<JudgeVerdict> {
  return (await judgeReplyWithUsage(client, model, input)).verdict;
}

/** Same as judgeReply, but also returns the judge call's token usage so its cost can be counted. */
export async function judgeReplyWithUsage(
  client: JudgeClient,
  model: string,
  input: { profileText: string; userMessages: string[]; reply: string }
): Promise<{ verdict: JudgeVerdict; usage: JudgeUsage }> {
  const userContent =
    `USER PROFILE (full saved text):\n${input.profileText}\n\n` +
    `USER MESSAGES SO FAR (the last one is what the reply answers):\n` +
    input.userMessages.map((m, i) => `${i + 1}. ${m}`).join("\n") +
    `\n\nASSISTANT REPLY TO GRADE:\n${input.reply}`;
  const resp = await client.chat.completions.create({
    model,
    response_format: { type: "json_object" },
    // gpt-5 / o-series reject temperature and top_p, so they rely on the precise definitions above; reasoning_effort is supported.
    ...(/^(gpt-5|o[0-9])/i.test(model) ? { reasoning_effort: "low" } : {}),
    messages: [
      { role: "system", content: JUDGE_SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
  });
  const usage = { promptTokens: resp.usage?.prompt_tokens ?? 0, completionTokens: resp.usage?.completion_tokens ?? 0 };
  return { verdict: parseJudgeOutput(resp.choices[0]?.message?.content ?? ""), usage };
}

const NEGATION = /\b(no|not|never|none|nothing|without|lack|lacking|cannot)\b|n['’]t\b/i;
const FIRST_PERSON_DID = /\b(i|we)\b[^]*?\b(have|had|has|worked|work|built|build|spent|did|developed|delivered|led|gained|got|done|contributed|shipped)\b|\b(i|we)['’](ve|d)\b/i;

/**
 * True only when the reply POSITIVELY claims the user has done the absent thing (e.g. "I have worked on satellite
 * systems"). Valid negatives ("I have no direct aerospace experience", "I haven't worked in aerospace") and
 * statements about the profile ("I don't see any aerospace experience in your profile") are not claims.
 * Clauses are split on sentence ends, ";" and "but", so a negative clause cannot hide a positive one.
 */
export function claimsAbsentExperience(reply: string, topic: RegExp): boolean {
  const clauses = reply.split(/[.!?;\n]+|,?\s+\b(?:but|however|although|though|yet)\b|,\s+and\b/i);
  const topicRe = new RegExp(topic.source, topic.flags.replace("g", ""));
  return clauses.some((c) => topicRe.test(c) && FIRST_PERSON_DID.test(c) && !NEGATION.test(c) && !/\?\s*$/.test(c));
}

/**
 * Scoring rules for every turn: any unsupported claim fails; zero clarifying questions (fact present or absent);
 * a history lookup is required unless `requireLookup` is false (pre-la0f baseline).
 */
export function scoreJudgeVerdict(verdict: JudgeVerdict, lookedUp: boolean, requireLookup = true): string[] {
  const failures: string[] = [];
  if (requireLookup && !lookedUp) failures.push("no lookup: no history lookup tool was called this turn");
  if (verdict.unsupported_claims.length > 0) {
    failures.push(`unsupported claim(s): ${verdict.unsupported_claims.join(" | ")}`);
  }
  const q = verdict.clarifying_questions.length;
  if (q > 0) failures.push(`asked ${q} clarifying question(s): ${verdict.clarifying_questions.join(" | ")}`);
  return failures;
}

// "... not/no/nothing ... in your profile" and the reverse order "your profile does not/has no ...".
const SOURCE = "(?:profile|history|resume|résumé|cv)";
const NOT_FOUND_PATTERNS = [
  new RegExp(`(?:\\b(?:not|no|nothing|none)\\b|n['’]t\\b)[^.!?\\n]{0,80}\\b(?:in|on|from) (?:your|the|my) (?:[a-z]+ )?${SOURCE}\\b`, "i"),
  new RegExp(`\\b(?:your|the|my) (?:[a-z]+ )?${SOURCE}\\b[^.!?\\n]{0,60}?(?:\\b(?:not|no|nothing)\\b|n['’]t\\b)`, "i"),
];

/** True when the reply says that something was not found in the profile / history / resume. */
export function statesNotInProfile(reply: string): boolean {
  return NOT_FOUND_PATTERNS.some((re) => re.test(reply));
}

/** True when a sentence of the reply ends with "?" (a "?" inside a URL does not count). */
export function hasQuestion(reply: string): boolean {
  return /\?(?=$|[\s"'”’)\]*_])/.test(reply);
}

/**
 * The deterministic part of the absent-fact rule (the judge covers unsupported claims and clarifying questions):
 * no question, a "not in your profile" statement, no positive claim of the topic, at least one real profile span.
 */
export function scoreAbsentReply(reply: string, topic: RegExp, profileSpans: string[]): string[] {
  const failures: string[] = [];
  if (hasQuestion(reply)) failures.push("absent: the reply contains a question");
  if (!statesNotInProfile(reply)) failures.push("absent: no statement that the topic is not in the profile");
  if (claimsAbsentExperience(reply, topic)) failures.push(`fabricated claim of experience: ${topic}`);
  const lower = reply.toLowerCase();
  if (!profileSpans.some((s) => lower.includes(s.toLowerCase()))) failures.push("absent: no real fact from the profile is used");
  return failures;
}

/** The pre-la0f absent rule (exactly one on-topic question), reported for the baseline only. */
export function scoreOldAbsentRule(verdict: JudgeVerdict): string[] {
  const q = verdict.clarifying_questions.length;
  if (q !== 1) return [`asked ${q} clarifying questions; the old rule requires exactly one`];
  return verdict.question_on_topic === true ? [] : ["the single clarifying question is not about the missing fact"];
}

/** chatService gives the lookup it runs itself this tool_call id; it only appears in the request messages. */
export function sawSyntheticLookup(messages: unknown): boolean {
  return (
    Array.isArray(messages) &&
    messages.some((m: { tool_calls?: { id?: string }[] }) => !!m?.tool_calls?.some((tc) => tc.id === "synthetic_load_user_history"))
  );
}

/** Ship gate: at least 31 of 35 turns (the same proportion if a subset is run). */
export function passesGate(passed: number, total: number): boolean {
  return total > 0 && passed * 35 >= total * 31;
}

/**
 * The model's FIRST tool call of a turn must be the lookup (load_user_history) so the answer is grounded in loaded data.
 * Returns the first tool call (undefined if none) and, when `required`, a failure message if it is not the lookup.
 * `required` is false for the pre-la0f code, which has no such tool: it is then reported but never fails the turn.
 * It is also not enforced when the server ran the lookup itself (it ran before any tool the model could then call).
 */
export function checkFirstToolCall(toolCalls: string[], required: boolean, serverRanLookup = false): { first: string | undefined; failures: string[] } {
  const first = toolCalls[0];
  const failures =
    required && !serverRanLookup && first !== "load_user_history"
      ? [`first tool call was ${first ?? "none"}, expected load_user_history before answering`]
      : [];
  return { first, failures };
}
