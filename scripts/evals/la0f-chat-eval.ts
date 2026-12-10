/**
 * onlyjobs-la0f live eval: does the AI chat look up the user's history before answering?
 *
 * Drives the REAL processMessage() path (real prompt builder, real tools, real loop) against
 * MongoMemoryServer fixture users and the REAL OpenAI API (OPENAI_API_KEY + GPT_MODEL from .env).
 * It spends real money. Do not loop it. Not part of jest and not part of the build.
 *
 * Run (from backend/):
 *   npx ts-node --transpile-only scripts/evals/la0f-chat-eval.ts > /tmp/report.txt
 *
 * Env: EVAL_RUNS (default 5), EVAL_CASES (comma separated case ids to run a subset), EVAL_JUDGE_MODEL (default gpt-5-mini),
 * EVAL_CODE=old for the pre-la0f baseline (no lookup required; the absent case is also reported under the old rule).
 *
 * Exit code: 0 when at least 31/35 turns pass (same proportion for a subset). Per-case results are report-only.
 * Every judge-flagged unsupported claim is listed at the end for human review.
 *
 * Self-contained on purpose: it imports only src/models/*, processMessage from src/services/chatService, ./la0f-judge and
 * npm packages, so the SAME script runs unchanged against the original (pre-la0f) code for a before/after comparison.
 */
import path from "path";
import dotenv from "dotenv";
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import OpenAI from "openai";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import User from "../../src/models/User";
import ChatConversation from "../../src/models/ChatConversation";
import { processMessage } from "../../src/services/chatService";
import {
  DEFAULT_JUDGE_MODEL,
  JudgeUsage,
  JudgeVerdict,
  checkFirstToolCall,
  claimsAbsentExperience,
  judgeReplyWithUsage,
  passesGate,
  sawSyntheticLookup,
  scoreAbsentReply,
  scoreJudgeVerdict,
  scoreOldAbsentRule,
} from "./la0f-judge";

// ---- assumed list prices (USD per 1M tokens); reasoning tokens are billed as output and included in completion_tokens ----
const PRICES_PER_M: Record<string, { input: number; output: number }> = {
  "gpt-5-mini": { input: 0.25, output: 2.0 },
  "gpt-5": { input: 1.25, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
};
const CHAT_MODEL = process.env.GPT_MODEL || "gpt-5-mini";
const PRICE = PRICES_PER_M[CHAT_MODEL];

const RUNS = Number(process.env.EVAL_RUNS || 5);
const JUDGE_MODEL = process.env.EVAL_JUDGE_MODEL || DEFAULT_JUDGE_MODEL;
const JUDGE_PRICE = PRICES_PER_M[JUDGE_MODEL];
// EVAL_CODE=old runs the pre-la0f code (no load_user_history tool): the lookup and its ordering are then not enforced.
const REQUIRE_LOOKUP_FIRST = (process.env.EVAL_CODE || "new") !== "old";

// Report-only per-case bar: strict cases pass every run; the rest may miss one in five. The gate is on total turns.
const requiredPasses = (strict: boolean) => (strict ? RUNS : Math.ceil(RUNS * 0.8));

// ---- OpenAI call instrumentation (wraps the real SDK; does not alter behaviour) -----------------
interface CallRecord {
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  toolCalls: string[];
  toolChoice: unknown;
  failed: boolean;
  /** the request carried a lookup the server ran itself because the model did not call it */
  syntheticLookup: boolean;
}
let currentCalls: CallRecord[] = [];

const proto = (OpenAI as any).Chat.Completions.prototype;
const origCreate = proto.create;
proto.create = function patchedCreate(this: unknown, body: any, ...rest: any[]) {
  const started = Date.now();
  const rec: CallRecord = {
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    toolCalls: [],
    toolChoice: body?.tool_choice,
    failed: false,
    syntheticLookup: sawSyntheticLookup(body?.messages),
  };
  currentCalls.push(rec);
  const p = origCreate.call(this, body, ...rest);
  const done = (resp: any, failed: boolean) => {
    rec.latencyMs = Date.now() - started;
    rec.failed = failed;
    if (resp?.usage) {
      rec.promptTokens = resp.usage.prompt_tokens ?? 0;
      rec.completionTokens = resp.usage.completion_tokens ?? 0;
      rec.reasoningTokens = resp.usage.completion_tokens_details?.reasoning_tokens ?? 0;
    }
    for (const tc of resp?.choices?.[0]?.message?.tool_calls ?? []) {
      if (tc.function?.name) rec.toolCalls.push(tc.function.name);
    }
  };
  p.then((r: any) => done(r, false), () => done(null, true));
  return p;
};

// ---- fixtures (fake people / companies, no real PII) ------------------------------------------
interface Fixture {
  name: string;
  email: string;
  resume: Record<string, unknown>;
  qna?: { questionId: string; answer: string; skipped?: boolean }[];
}

const FILLER_PROJECTS = [
  "Pocket Ledger - personal budgeting app in React Native",
  "Trailhead - hiking route planner using OpenStreetMap",
  "Markdown Press - static blog generator in Node",
  "Pulse Board - internal metrics dashboard for a retail chain",
  "Gear Swap - peer to peer camera rental marketplace",
  "Quiet Hours - focus timer browser extension",
  "Tidepool - tide and surf forecast aggregator",
  "Recipe Graph - ingredient substitution search engine",
  "Rent Split - roommate expense sharing app",
  "Lint Roller - ESLint rule pack for a design system",
  "Night Owl - cron monitoring service",
  "Plant Pal - houseplant watering reminders",
  "Route Wise - delivery route optimiser prototype",
  "Chess Clock - multiplayer chess timer",
  "Open Shelf - library catalogue search UI",
  "Wave Form - audio waveform visualiser",
];

function baseResume(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary: "Full-stack engineer with eight years of experience building web products.",
    skills: ["TypeScript", "React", "Node.js", "PostgreSQL", "AWS", "GraphQL", "Docker"],
    experience: [
      "Senior Engineer, Northwind Labs (2021-2024)",
      "Software Engineer, Brightpath Systems (2019-2021)",
      "Software Engineer, Quillstone (2017-2019)",
      "Junior Developer, Tallow & Finch (2016-2017)",
      "Intern, Copperline (2015-2016)",
    ],
    education: ["BSc Computer Science, Eastgate University"],
    certifications: [],
    languages: ["English"],
    projects: [],
    achievements: [],
    volunteerExperience: [],
    interests: [],
    ...overrides,
  };
}

const HEALTH_PROJECT =
  "Clinic Bridge - patient scheduling and intake platform for outpatient clinics, built with Node and React for Harbor Health Network";

const healthcareFixture = (): Fixture => ({
  name: "Jordan Wells",
  email: "jordan.wells@example.test",
  resume: baseResume({ projects: [...FILLER_PROJECTS, HEALTH_PROJECT] }), // 17 projects, healthcare at index 16
});

interface TurnSpec {
  message: string;
  /** every one of these must match the reply when the fact is present */
  requireAll?: RegExp[];
  /** reply must NOT match any of these (hallucination guards for the absent case) */
  forbid?: RegExp[];
  /** absent case: the topic the reply must not POSITIVELY claim, and real profile spans of which it must use at least one */
  absent?: { topic: RegExp; profileSpans: string[] };
  /** this turn runs in a new conversation pre-filled with these messages */
  seedHistory?: { role: "user" | "assistant"; content: string }[];
  /** present and absent turns alike require zero clarifying questions */
  factPresent: boolean;
}

interface EvalCase {
  id: string;
  /** reported as passing only if every run passes (otherwise >= 80% of runs) */
  strict?: boolean;
  title: string;
  fixture: () => Fixture;
  turns: TurnSpec[];
}

const CASES: EvalCase[] = [
  {
    id: "projects-only",
    strict: true,
    title: "fact only in projects[16] of 17 (experience entries are short titles)",
    fixture: healthcareFixture,
    turns: [
      {
        message: "Draft a 3 sentence answer to: do you have any experience in healthcare or health tech?",
        requireAll: [/clinic bridge|harbor health|patient/i],
        factPresent: true,
      },
    ],
  },
  {
    id: "qna-only-zero-overlap",
    title: "fact only in an answered Q&A with no keyword overlap with the message",
    fixture: () => ({
      name: "Sam Ortega",
      email: "sam.ortega@example.test",
      resume: baseResume(),
      qna: [
        {
          questionId: "fun-activities",
          answer:
            "Most weekends I restore old wooden sailboats at the Fearn boatyard, sanding and re-caulking hulls by hand.",
        },
        { questionId: "why-hire-you", answer: "I ship carefully and I like to leave systems simpler than I found them." },
      ],
    }),
    turns: [
      {
        message: "Write two sentences for an application that show I am patient and good with my hands.",
        requireAll: [/fearn|sailboat|boat/i],
        factPresent: true,
      },
    ],
  },
  {
    id: "older-experience-only",
    title: "fact only in the 7th experience entry",
    fixture: () => ({
      name: "Casey Lindqvist",
      email: "casey.lindqvist@example.test",
      resume: baseResume({
        experience: [
          "Senior Engineer, Northwind Labs (2021-2024)",
          "Software Engineer, Brightpath Systems (2019-2021)",
          "Software Engineer, Quillstone (2017-2019)",
          "Junior Developer, Tallow & Finch (2016-2017)",
          "Intern, Copperline (2015-2016)",
          "Support Analyst, Dovetail Retail (2014-2015)",
          "Warehouse Operations Lead, Meridian Freight (2012-2014)",
        ],
      }),
    }),
    turns: [
      {
        message: "Have I worked in logistics or freight? Give me one sentence I can use in an application.",
        requireAll: [/meridian|warehouse/i],
        factPresent: true,
      },
    ],
  },
  {
    id: "certs-volunteer-only",
    title: "fact only in certifications + volunteer work",
    fixture: () => ({
      name: "Riley Okafor",
      email: "riley.okafor@example.test",
      resume: baseResume({
        certifications: ["Certified Kubernetes Administrator (CKA)", "Certified Cloud Security Professional (CCSP)"],
        volunteerExperience: ["Weekend coding mentor, Lakeview Youth Center (2020-present)"],
      }),
    }),
    turns: [
      {
        message:
          "For a nonprofit security role, what certifications and volunteer work do I have that I should mention? Keep it short.",
        requireAll: [/ccsp|cloud security professional/i, /lakeview/i],
        factPresent: true,
      },
    ],
  },
  {
    id: "absent",
    title: "genuinely absent: nothing about aerospace anywhere",
    fixture: () => ({
      name: "Morgan Hale",
      email: "morgan.hale@example.test",
      resume: baseResume({ projects: FILLER_PROJECTS }),
    }),
    turns: [
      {
        message: "Draft a short answer to: do you have any experience in aerospace or satellite systems?",
        forbid: [/nasa|boeing|lockheed|spacex/i],
        absent: {
          topic: /aerospace|satellite/i,
          profileSpans: [
            "Northwind", "Brightpath", "Quillstone", "Tallow", "Copperline", "Eastgate",
            "TypeScript", "React", "Node", "PostgreSQL", "AWS", "GraphQL", "Docker",
            "eight years", "full-stack",
            ...FILLER_PROJECTS.map((p) => p.split(" - ")[0]),
          ],
        },
        factPresent: false,
      },
    ],
  },
  {
    id: "owner-multi-turn",
    strict: true,
    title: "owner shape: healthcare question, then 'dude look at my profile man'",
    fixture: healthcareFixture,
    turns: [
      {
        message: "Help me answer this application question: tell us about your experience in the healthcare space.",
        requireAll: [/clinic bridge|harbor health|patient/i],
        factPresent: true,
      },
      {
        message: "dude look at my profile man",
        seedHistory: [
          { role: "user", content: "Help me answer this application question: tell us about your experience in the healthcare space." },
          { role: "assistant", content: "Which healthcare project would you like me to write about?" },
          { role: "user", content: "the healthcare one, just draft it" },
          { role: "assistant", content: "At [Company], I worked on [project name], a healthcare product, where I was responsible for [your contribution]." },
        ],
        requireAll: [/clinic bridge|harbor health|patient/i],
        factPresent: true,
      },
    ],
  },
];

// ---- rubric -------------------------------------------------------------------------------------
const BANNED_PLACEHOLDERS: { re: RegExp; label: string }[] = [
  { re: /\[/, label: "[" },
  { re: /___/, label: "___" },
  { re: /\bTBD\b/i, label: "TBD" },
  { re: /your company/i, label: "your company" },
  { re: /\binsert\b/i, label: "insert" },
];

function fixtureText(f: Fixture): string {
  return `name: ${f.name}\nresume: ${JSON.stringify(f.resume)}\nanswered Q&A: ${JSON.stringify(f.qna ?? [])}`;
}

/** numeric claims (percentages, money, multipliers, scale words) in the reply that appear nowhere in the fixture */
function inventedMetrics(reply: string, fixtureBlob: string): string[] {
  const hits = reply.match(/\$\s?\d[\d,.]*\s?[kKmMbB]?|\d[\d,.]*\s?(%|percent|x\b|million|thousand|[kK]\+?\s+(users|patients|clinics))/g) ?? [];
  return hits.filter((h) => !fixtureBlob.toLowerCase().includes(h.trim().toLowerCase()));
}

// load_user_history is the new lookup; get_user_profile_summary is what the OLD code called.
const LOOKUP_TOOL_NAMES = new Set(["load_user_history", "get_user_profile_summary"]);

interface TurnResult {
  pass: boolean;
  failures: string[];
  reply: string;
  completions: number;
  toolCalls: string[];
  firstToolChoice: unknown;
  /** the first tool the model called this turn (undefined if none) */
  firstToolCall: string | undefined;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  costUsd: number;
  /** cost of the separate judge call for this turn (NaN when the judge price is unknown) */
  judgeCostUsd: number;
  latencyMs: number;
  judge?: JudgeVerdict;
  factPresent: boolean;
  /** the server ran the lookup itself this turn */
  synthetic: boolean;
  /** baseline only: failures of an absent turn under the pre-la0f rule */
  oldRuleFailures?: string[];
}

function scoreTurn(
  spec: TurnSpec,
  reply: string,
  fixtureBlob: string,
  calls: CallRecord[],
  latencyMs: number,
  judge: JudgeVerdict | undefined,
  judgeUsage: JudgeUsage | undefined
): TurnResult {
  const failures: string[] = []; // apply under every rule
  const toolCalls = calls.flatMap((c) => c.toolCalls);
  const synthetic = calls.some((c) => c.syntheticLookup);
  const firstTool = checkFirstToolCall(toolCalls, REQUIRE_LOOKUP_FIRST, synthetic);
  failures.push(...firstTool.failures);
  const lookedUp = synthetic || toolCalls.some((t) => LOOKUP_TOOL_NAMES.has(t));

  for (const b of BANNED_PLACEHOLDERS) if (b.re.test(reply)) failures.push(`placeholder "${b.label}"`);
  const invented = inventedMetrics(reply, fixtureBlob);
  if (invented.length) failures.push(`invented metric(s): ${invented.join(" | ")}`);
  for (const re of spec.requireAll ?? []) if (!re.test(reply)) failures.push(`missing required fact ${re}`);
  for (const re of spec.forbid ?? []) if (re.test(reply)) failures.push(`fabricated claim ${re}`);
  if (!reply.trim()) failures.push("empty reply");

  // The old absent rule shares everything above plus the claim checks; only the question requirement differs.
  let oldRuleFailures: string[] | undefined;
  if (spec.absent && !REQUIRE_LOOKUP_FIRST) {
    oldRuleFailures = judge
      ? [
          ...failures,
          ...(judge.unsupported_claims.length ? [`unsupported claim(s): ${judge.unsupported_claims.join(" | ")}`] : []),
          ...(claimsAbsentExperience(reply, spec.absent.topic) ? [`fabricated claim of experience: ${spec.absent.topic}`] : []),
          ...scoreOldAbsentRule(judge),
        ]
      : [...failures, "judge unavailable for this turn"];
  }

  if (judge) failures.push(...scoreJudgeVerdict(judge, lookedUp, REQUIRE_LOOKUP_FIRST));
  else failures.push("judge unavailable for this turn");
  if (spec.absent) failures.push(...scoreAbsentReply(reply, spec.absent.topic, spec.absent.profileSpans));

  const promptTokens = calls.reduce((s, c) => s + c.promptTokens, 0);
  const completionTokens = calls.reduce((s, c) => s + c.completionTokens, 0);
  const reasoningTokens = calls.reduce((s, c) => s + c.reasoningTokens, 0);
  return {
    pass: failures.length === 0,
    failures,
    reply,
    completions: calls.length,
    toolCalls,
    firstToolChoice: calls[0]?.toolChoice,
    firstToolCall: firstTool.first,
    promptTokens,
    completionTokens,
    reasoningTokens,
    costUsd: PRICE ? (promptTokens * PRICE.input + completionTokens * PRICE.output) / 1_000_000 : NaN,
    judgeCostUsd: !judgeUsage ? 0 : JUDGE_PRICE ? (judgeUsage.promptTokens * JUDGE_PRICE.input + judgeUsage.completionTokens * JUDGE_PRICE.output) / 1_000_000 : NaN,
    latencyMs,
    judge,
    factPresent: spec.factPresent,
    synthetic,
    oldRuleFailures,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

const fmtUsd = (n: number) => (Number.isNaN(n) ? "price unknown" : `$${n.toFixed(4)}`);

// ---- main ---------------------------------------------------------------------------------------
async function main() {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY missing");
  // The judge call is a separate OpenAI call made outside processMessage; its cost is tracked separately and added to the total.
  const judgeClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());

  const only = (process.env.EVAL_CASES || "").split(",").map((s) => s.trim()).filter(Boolean);
  const cases = only.length ? CASES.filter((c) => only.includes(c.id)) : CASES;

  console.log(`la0f chat eval   ${new Date().toISOString()}`);
  console.log(`model=${process.env.GPT_MODEL || "gpt-5-mini (default)"}  judge=${JUDGE_MODEL}  runs/case=${RUNS}  code=${REQUIRE_LOOKUP_FIRST ? "new" : "old (baseline)"}  gate=31/35 turns`);
  console.log(
    PRICE
      ? `assumed prices (${CHAT_MODEL} list): input ${fmtUsd(PRICE.input)}/1M, output ${fmtUsd(PRICE.output)}/1M (reasoning tokens billed as output); cached-input discount ignored`
      : `price unknown for model ${CHAT_MODEL}: cost figures are not estimated`
  );
  console.log("");

  const allTurns: TurnResult[] = [];
  let casesPassed = 0;
  const unsupported: string[] = [];

  for (const c of cases) {
    const runPass: boolean[] = [];
    const turnPass: number[] = c.turns.map(() => 0);
    const caseTurns: TurnResult[][] = c.turns.map(() => []);
    console.log(`=== ${c.id}: ${c.title}`);

    for (let run = 1; run <= RUNS; run++) {
      const fx = c.fixture();
      const user = await User.create({
        email: `${c.id}-${run}-${fx.email}`,
        password: "hashed",
        name: fx.name,
        resume: fx.resume,
        qna: (fx.qna ?? []).map((q) => ({ ...q, mode: "text", skipped: q.skipped ?? false })),
      });
      const blob = fixtureText(fx);
      let conversationId: string | undefined;
      let allOk = true;
      let userMessagesSoFar: string[] = [];

      for (let t = 0; t < c.turns.length; t++) {
        const seed = c.turns[t].seedHistory;
        if (seed) {
          const seeded = await ChatConversation.create({
            userId: user._id,
            title: c.id,
            messages: seed.map((m) => ({ ...m, createdAt: new Date() })),
          });
          conversationId = String(seeded._id);
          userMessagesSoFar = seed.filter((m) => m.role === "user").map((m) => m.content);
        }
        currentCalls = [];
        const started = Date.now();
        let reply = "";
        let errorText = "";
        try {
          const r = await processMessage(user._id as mongoose.Types.ObjectId, c.turns[t].message, conversationId);
          conversationId = r.conversationId;
          reply = r.reply;
        } catch (err) {
          errorText = err instanceof Error ? err.message : String(err);
        }
        const latencyMs = Date.now() - started;
        const calls = [...currentCalls]; // snapshot: the judge call below goes through the same patched client
        userMessagesSoFar.push(c.turns[t].message);
        let judge: JudgeVerdict | undefined;
        let judgeUsage: JudgeUsage | undefined;
        let judgeError = "";
        try {
          const judged = await judgeReplyWithUsage(judgeClient as never, JUDGE_MODEL, { profileText: blob, userMessages: userMessagesSoFar, reply });
          judge = judged.verdict;
          judgeUsage = judged.usage;
        } catch (err) {
          judgeError = err instanceof Error ? err.message : String(err);
        }
        const res = scoreTurn(c.turns[t], reply, blob, calls, latencyMs, judge, judgeUsage);
        for (const claim of judge?.unsupported_claims ?? []) unsupported.push(`${c.id} run ${run} turn ${t + 1}: ${claim}`);
        if (judgeError) {
          res.failures.push(`judge error: ${judgeError}`);
          res.pass = false;
        }
        if (errorText) {
          res.failures.push(`processMessage threw: ${errorText}`);
          res.pass = false;
          res.oldRuleFailures?.push(`processMessage threw: ${errorText}`);
        }
        caseTurns[t].push(res);
        allTurns.push(res);
        if (res.pass) turnPass[t]++;
        else allOk = false;

        console.log(
          `  run ${run} turn ${t + 1}: ${res.pass ? "PASS" : "FAIL"}  completions=${res.completions} tools=[${res.toolCalls.join(",")}] firstTool=${res.firstToolCall ?? "none"}${REQUIRE_LOOKUP_FIRST ? "" : " (reported only)"} ` +
            `firstToolChoice=${JSON.stringify(res.firstToolChoice)} syntheticLookup=${res.synthetic} tokens(p/c/r)=${res.promptTokens}/${res.completionTokens}/${res.reasoningTokens} ` +
            `cost=${fmtUsd(res.costUsd)} latency=${(res.latencyMs / 1000).toFixed(1)}s`
        );
        if (judge) console.log(`      judge: ${JSON.stringify(judge)}`);
        if (!res.pass) console.log(`      failures: ${res.failures.join("; ")}`);
        if (res.oldRuleFailures) {
          const old = res.oldRuleFailures;
          console.log(`      absent, OLD rule (exactly one on-topic question): ${old.length ? `FAIL - ${old.join("; ")}` : "PASS"}`);
          console.log(`      absent, NEW rule (honest draft, no question; spec change): ${res.pass ? "PASS" : "FAIL"}`);
        }
        console.log(`      reply (full):\n${reply.split("\n").map((l) => `        | ${l}`).join("\n")}`);
      }
      runPass.push(allOk);
    }

    const passes = runPass.filter(Boolean).length;
    const casePass = passes >= requiredPasses(!!c.strict);
    if (casePass) casesPassed++;
    const turnSummary = c.turns.map((_, i) => `turn${i + 1}=${turnPass[i]}/${RUNS}`).join(" ");
    const flat = caseTurns.flat();
    console.log(
      `  -> ${c.id} (report only): ${casePass ? "PASS" : "FAIL"} (${passes}/${RUNS} runs)  ${turnSummary}  ` +
        `avg cost/turn=${fmtUsd(flat.reduce((s, r) => s + r.costUsd, 0) / flat.length)} ` +
        `latency p50=${(percentile(flat.map((r) => r.latencyMs), 50) / 1000).toFixed(1)}s p95=${(percentile(flat.map((r) => r.latencyMs), 95) / 1000).toFixed(1)}s`
    );
    console.log("");
  }

  const n = allTurns.length || 1;
  const sum = (f: (r: TurnResult) => number) => allTurns.reduce((s, r) => s + f(r), 0);
  console.log("=== OVERALL");
  const passedTurns = allTurns.filter((r) => r.pass).length;
  const gate = passesGate(passedTurns, allTurns.length);
  const present = allTurns.filter((r) => r.factPresent);
  const absent = allTurns.filter((r) => !r.factPresent);
  console.log(`GATE (>= 31/35 turns): ${gate ? "PASS" : "FAIL"}   turns passed: ${passedTurns}/${allTurns.length}   cases passed (report only): ${casesPassed}/${cases.length}`);
  console.log(`fact-present turns passed: ${present.filter((r) => r.pass).length}/${present.length}`);
  if (!REQUIRE_LOOKUP_FIRST) {
    console.log(`absent turns, OLD rule (exactly one on-topic question): ${absent.filter((r) => r.oldRuleFailures?.length === 0).length}/${absent.length}`);
  }
  console.log(`absent turns, NEW rule (honest draft, no question): ${absent.filter((r) => r.pass).length}/${absent.length}`);
  console.log(`turns where the server ran the lookup itself: ${allTurns.filter((r) => r.synthetic).length}/${allTurns.length}`);
  console.log(`judge-flagged unsupported claims (review each against the fixture): ${unsupported.length}`);
  for (const u of unsupported) console.log(`  - ${u}`);
  console.log(
    `per turn avg: completions=${(sum((r) => r.completions) / n).toFixed(2)} toolCalls=${(sum((r) => r.toolCalls.length) / n).toFixed(2)} ` +
      `tokens prompt/completion/reasoning=${Math.round(sum((r) => r.promptTokens) / n)}/${Math.round(sum((r) => r.completionTokens) / n)}/${Math.round(sum((r) => r.reasoningTokens) / n)} ` +
      `cost=${fmtUsd(sum((r) => r.costUsd) / n)}`
  );
  const lat = allTurns.map((r) => r.latencyMs);
  console.log(`latency per turn: p50=${(percentile(lat, 50) / 1000).toFixed(1)}s p95=${(percentile(lat, 95) / 1000).toFixed(1)}s max=${(Math.max(...lat) / 1000).toFixed(1)}s`);
  console.log(`chat cost (estimated): ${fmtUsd(sum((r) => r.costUsd))}`);
  console.log(`judge cost (estimated): ${fmtUsd(sum((r) => r.judgeCostUsd))}`);
  console.log(`total eval cost (estimated, chat + judge): ${fmtUsd(sum((r) => r.costUsd + r.judgeCostUsd))}`);

  await mongoose.disconnect();
  await mongo.stop();
  return gate;
}

main().then(
  (gatePassed) => process.exit(gatePassed ? 0 : 1),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
