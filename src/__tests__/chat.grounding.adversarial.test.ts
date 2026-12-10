// OpenAI mock must be declared before importing chatService (module-level singleton compatible)
jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const MockConstructor = jest.fn().mockReturnValue({
    chat: { completions: { create: mockCreate } },
  });
  (MockConstructor as any).__mockCreate = mockCreate;
  return { __esModule: true, default: MockConstructor };
});

jest.mock('../middleware/authMiddleware', () => ({
  protect: (_req: any, _res: any, next: any) => next(),
}));

import OpenAI from 'openai';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import User from '../models/User';
import JobListing from '../models/JobListing';
import MatchRecord from '../models/MatchRecord';
import ChatConversation from '../models/ChatConversation';
import ChatMemory from '../models/ChatMemory';
import { processMessage } from '../services/chatService';
import chatRoutes from '../routes/chatRoutes';
import { queueHistoryLookup, historyPayload, historyToolMessage, systemPromptOf } from './chat.history.helpers';

const MockOpenAI = OpenAI as unknown as jest.Mock;

let testUserId: mongoose.Types.ObjectId;
let mockCreate: jest.Mock;

const defaultMockResponse = {
  choices: [{
    message: { role: 'assistant' as const, content: 'Test response', tool_calls: undefined },
    finish_reason: 'stop' as const,
  }],
};

const testApp = express();
testApp.use(express.json());
testApp.use((req: any, _res: any, next: any) => {
  req.user = { _id: testUserId };
  next();
});
testApp.use('/api/chat', chatRoutes);
testApp.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = res.statusCode !== 200 ? res.statusCode : 500;
  res.status(status).json({ error: err.message });
});

let emailSeq = 0;
function uniqueEmail(tag: string): string {
  emailSeq++;
  return `chat-adv-${tag}-${emailSeq}-${testUserId.toHexString().slice(0, 8)}@example.com`;
}

beforeEach(() => {
  testUserId = new mongoose.Types.ObjectId();
  mockCreate = (MockOpenAI as any).__mockCreate as jest.Mock;
  mockCreate.mockClear();
  mockCreate.mockResolvedValue(defaultMockResponse);
});

// ---------------------------------------------------------------------------
// §1 MODEL — main completion call must use GPT_MODEL||"gpt-5-mini" and must
//            NOT carry temperature / top_p (gpt-5-mini rejects sampling params)
// ---------------------------------------------------------------------------

describe('§1 MODEL — completion call arguments', () => {
  it('uses process.env.GPT_MODEL when set', async () => {
    const origModel = process.env.GPT_MODEL;
    process.env.GPT_MODEL = 'gpt-adversarial-model-sentinel';
    try {
      await processMessage(testUserId.toString(), 'Hello');
    } finally {
      if (origModel === undefined) delete process.env.GPT_MODEL;
      else process.env.GPT_MODEL = origModel;
    }

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const callArgs = mockCreate.mock.calls[0][0] as any;
    expect(callArgs.model).toBe('gpt-adversarial-model-sentinel');
  });

  it('falls back to "gpt-5-mini" when GPT_MODEL env var is absent', async () => {
    const origModel = process.env.GPT_MODEL;
    delete process.env.GPT_MODEL;
    try {
      await processMessage(testUserId.toString(), 'Hello');
    } finally {
      if (origModel !== undefined) process.env.GPT_MODEL = origModel;
    }

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const callArgs = mockCreate.mock.calls[0][0] as any;
    expect(callArgs.model).toBe('gpt-5-mini');
  });

  it('NO temperature key in the main completion call (gpt-5-mini rejects it)', async () => {
    await processMessage(testUserId.toString(), 'Tell me about myself');

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const callArgs = mockCreate.mock.calls[0][0] as any;
    expect(callArgs).not.toHaveProperty('temperature');
  });

  it('NO top_p key in the main completion call', async () => {
    await processMessage(testUserId.toString(), 'What are my strengths?');

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const callArgs = mockCreate.mock.calls[0][0] as any;
    expect(callArgs).not.toHaveProperty('top_p');
  });

  it('no sampling parameters on ANY completion call during a message cycle', async () => {
    await processMessage(testUserId.toString(), 'Help me draft a cover letter');

    for (const [i, call] of mockCreate.mock.calls.entries()) {
      const args = call[0] as any;
      expect(args).not.toHaveProperty('temperature');
      expect(args).not.toHaveProperty('top_p');
      expect(args).not.toHaveProperty('frequency_penalty');
      expect(args).not.toHaveProperty('presence_penalty');
      void i; // suppress unused-var lint
    }
  });
});

// ---------------------------------------------------------------------------
// §2 ANTI-FABRICATION — system message must contain explicit grounding /
//    honesty instructions telling the model not to invent profile details
// ---------------------------------------------------------------------------

describe('§2 ANTI-FABRICATION — grounding instructions in system message', () => {
  it('system message contains anti-fabrication / grounding language', async () => {
    await processMessage(testUserId.toString(), 'Tell me about my career');

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const msgs = mockCreate.mock.calls[0][0].messages as any[];
    const sys = msgs.find((m: any) => m.role === 'system');
    expect(sys).toBeDefined();

    // Contract: forbids inventing career/company facts, tells model to ask when detail missing
    expect(sys.content).toMatch(/grounding|do not invent|not.*(in|present).*profile|ask/i);
  });

  it('grounding instruction is present even with a minimal profile (no resume, no Q&A)', async () => {
    const user = await User.create({
      email: uniqueEmail('noprofile'),
      password: 'hashed',
      name: 'Bare User',
    });
    testUserId = user._id as mongoose.Types.ObjectId;

    await processMessage(testUserId.toString(), 'Draft a cover letter for me');

    const msgs = mockCreate.mock.calls[0][0].messages as any[];
    const sys = msgs.find((m: any) => m.role === 'system');
    expect(sys).toBeDefined();
    expect(sys.content).toMatch(/grounding|do not invent|not.*(in|present).*profile|ask/i);
  });
});

// ---------------------------------------------------------------------------
// §3 KEY REGRESSION — every answered Q&A reaches the model regardless of keyword overlap.
//
//    onlyjobs-la0f: the system prompt no longer carries Q&A bodies at all (neither lexically retrieved nor
//    "full" injection). Every turn is forced through load_user_history, whose result carries ALL answered,
//    non-skipped Q&A with the question text. The assertions therefore read the TOOL PAYLOAD the model sees on
//    its second completion, and also pin that the system prompt does not carry the bodies.
//
//    Test design (unchanged): the "preferred-ide" question ("What is your preferred IDE and why?") holds a
//    Fearn answer, and the message is about "small-team ownership" - ZERO content-bearing overlap.
// ---------------------------------------------------------------------------

describe('§3 KEY REGRESSION — Q&A reaches the model via the lookup payload regardless of keyword overlap', () => {
  it('[REGRESSION] Fearn answer is in the lookup payload even with zero keyword overlap (preferred-ide vs small-team ownership)', async () => {
    const DISTINCTIVE =
      'At Fearn I was the sole engineer alongside two non-technical co-founders, on a platform where users run bulk actions on thousands of records';

    const user = await User.create({
      email: uniqueEmail('fearn'),
      password: 'hashed',
      name: 'Fearn Engineer',
      resume: { skills: ['TypeScript'], summary: 'Solo engineer at early-stage startup' },
      qna: [
        {
          questionId: 'preferred-ide',
          answer: DISTINCTIVE,
          mode: 'text',
          skipped: false,
        },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(
      testUserId.toString(),
      'Draft a reply for this application prompt about small-team ownership',
    );

    expect(mockCreate).toHaveBeenCalledTimes(2);
    // First completion is forced to the lookup tool
    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual({ type: 'function', function: { name: 'load_user_history' } });

    // The answer is in what the model reads on its next completion - verbatim, with its question
    const payload = historyPayload(mockCreate);
    expect(payload.qna).toHaveLength(1);
    expect(payload.qna[0].answer).toBe(DISTINCTIVE);
    expect(payload.qna[0].question).toBe('What is your preferred IDE and why?');

    // ...and the system prompt no longer carries Q&A bodies or a Q&A block
    const content = systemPromptOf(mockCreate, 0);
    expect(content).not.toContain(DISTINCTIVE);
    expect(content).not.toContain('<user_qna_data>');
  });

  it('multiple answers are in the payload verbatim even when neither question overlaps with the message', async () => {
    const MARK_A = 'ADVERSARIAL_MARK_ALPHA_unique9182_career_started';
    const MARK_B = 'ADVERSARIAL_MARK_BETA_unique7463_workplace_culture';

    const user = await User.create({
      email: uniqueEmail('multi-mark'),
      password: 'hashed',
      name: 'Marker User',
      resume: { skills: ['Go'] },
      qna: [
        { questionId: 'how-you-started', answer: MARK_A, mode: 'text', skipped: false },
        { questionId: 'workplace-culture-values', answer: MARK_B, mode: 'text', skipped: false },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'What IDE configuration do you recommend for TypeScript?');

    const answers = historyPayload(mockCreate).qna.map((q: any) => q.answer);
    expect(answers).toEqual([MARK_A, MARK_B]);
  });

  it('skipped entry answer text is absent from the payload and the system prompt (skipped=true)', async () => {
    const SKIPPED_ANSWER = 'SKIPPED_ANSWER_MUST_NOT_APPEAR_unique5521';

    const user = await User.create({
      email: uniqueEmail('skipped-marker'),
      password: 'hashed',
      name: 'Skip Marker User',
      resume: { skills: ['Ruby'] },
      qna: [
        { questionId: 'your-story', answer: SKIPPED_ANSWER, mode: 'text', skipped: true },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Tell me your story about growing up');

    expect(systemPromptOf(mockCreate, 0)).not.toContain(SKIPPED_ANSWER);
    expect(historyToolMessage(mockCreate)).not.toContain(SKIPPED_ANSWER);
    expect(historyPayload(mockCreate).qna).toEqual([]);
  });

  it('empty-string answer (skipped=false) is not delivered — treated as blank/unanswered', async () => {
    // Contract §3: "Skipped or empty answers are NOT injected."
    const user = await User.create({
      email: uniqueEmail('empty-ans'),
      password: 'hashed',
      name: 'Empty Ans User',
      resume: { skills: ['Python'] },
      qna: [
        { questionId: 'leadership-style', answer: '', mode: 'text', skipped: false },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'How would you describe your leadership style?');

    expect(historyPayload(mockCreate).qna).toEqual([]);
    expect(systemPromptOf(mockCreate, 0)).toContain('0 answered Q&A');
  });

  it('mixed: answered entry present in the payload; adjacent skipped entry absent', async () => {
    const ANSWERED_MARK = 'ANSWERED_CONTENT_XYZ_unique3847';
    const SKIPPED_MARK = 'SKIPPED_CONTENT_XYZ_unique2958';

    const user = await User.create({
      email: uniqueEmail('mixed'),
      password: 'hashed',
      name: 'Mixed User',
      resume: { skills: ['Rust'] },
      qna: [
        { questionId: 'your-story', answer: ANSWERED_MARK, mode: 'text', skipped: false },
        { questionId: 'fun-activities', answer: SKIPPED_MARK, mode: 'text', skipped: true },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Help me describe my IDE and tooling preferences');

    const raw = historyToolMessage(mockCreate);
    expect(raw).toContain(ANSWERED_MARK);
    expect(raw).not.toContain(SKIPPED_MARK);
    expect(historyPayload(mockCreate).qna).toHaveLength(1);
  });

  it('voice-transcribed answer is in the payload even with no keyword overlap', async () => {
    const VOICE_MARK = 'VOICE_ANSWER_UNIQUE_8821: I built a distributed load balancer in Go for fun';

    const user = await User.create({
      email: uniqueEmail('voice-mark'),
      password: 'hashed',
      name: 'Voice Mark User',
      resume: { skills: ['Go'] },
      qna: [
        { questionId: 'salary-expectations', answer: VOICE_MARK, mode: 'voice', skipped: false },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Draft a cover letter talking about my IDE setup');

    const q = historyPayload(mockCreate).qna[0];
    expect(q.answer).toBe(VOICE_MARK);
    expect(q.mode).toBe('voice');
  });
});

// ---------------------------------------------------------------------------
// §4 JOB CONVERSATIONS — job context stays in the system prompt; the profile
//    Q&A is NOT injected into it (onlyjobs-la0f) but reaches the model through
//    the same forced load_user_history lookup as general chat.
// ---------------------------------------------------------------------------

describe('§4 JOB CONVERSATIONS — job context in the prompt, profile Q&A via the lookup', () => {
  // Inline helpers matching the pattern from chat.job.test.ts
  async function makeJobChatUser() {
    emailSeq++;
    return User.create({
      _id: testUserId,
      name: 'Job Chat Adversarial',
      email: `chat-adv-jobconv-${emailSeq}-${Date.now()}@example.com`,
      password: 'hashed',
      isVerified: true,
      resume: { summary: 'Engineer', skills: ['TypeScript'], experience: [], education: [] },
      preferences: {
        matchingEnabled: true,
        remoteOnly: false,
        minSalary: 0,
        location: [],
        jobTypes: [],
        industries: [],
        minScore: 30,
      },
      walletBalance: 1.00,
      skippedJobs: [],
      qna: [
        // "What do you do for fun?" — tokens: fun — zero overlap with the job message
        {
          questionId: 'fun-activities',
          answer: 'JOB_CONV_UNRELATED_ANSWER_unique8847: I enjoy competitive archery and building model ships as hobbies',
          mode: 'text',
          skipped: false,
        },
      ],
    });
  }

  async function makeJobListing() {
    return JobListing.create({
      title: 'Senior TypeScript Engineer',
      company: 'TechCorp',
      location: ['Remote'],
      tags: ['remote'],
      source: 'linkedin',
      description: 'Build backend APIs with Node.js and TypeScript.',
      url: 'https://techcorp.example.com/jobs/adv-test-1',
      salary: { min: 100000, max: 150000, currency: 'USD' },
      postedDate: new Date('2026-08-01'),
    });
  }

  async function makeMatchRecord(jobId: mongoose.Types.ObjectId) {
    return MatchRecord.create({
      userId: testUserId,
      jobId,
      matchScore: 78,
      verdict: 'Good Match',
      reasoning: 'Strong TypeScript and Node.js skills.',
      freshness: 'Fresh',
      skipped: false,
      applied: null,
    });
  }

  it('job conversation: <job_match_context> in the system prompt, profile Q&A only in the lookup payload', async () => {
    await makeJobChatUser();
    const job = await makeJobListing();
    const match = await makeMatchRecord(job._id as mongoose.Types.ObjectId);

    // Create job conversation via the upsert endpoint
    const upsertRes = await request(testApp)
      .post('/api/chat/conversations')
      .send({ contextType: 'job', contextMatchId: String(match._id) });
    expect(upsertRes.status).toBe(200);
    const { conversationId } = upsertRes.body;
    queueHistoryLookup(mockCreate);

    // Message with NO overlap with "fun", "activities", "archery", "model", "ships"
    const msgRes = await request(testApp)
      .post('/api/chat')
      .send({ message: 'What does this engineering position involve?', conversationId });

    expect(msgRes.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledTimes(2);

    const callArgs = mockCreate.mock.calls[0][0];
    const sys = (callArgs.messages as any[]).find((m: any) => m.role === 'system');
    expect(sys).toBeDefined();
    const content: string = sys.content;

    // Job context must be present
    expect(content).toContain('<job_match_context>');
    expect(content).toContain('Senior TypeScript Engineer');

    // Profile Q&A is not part of the system prompt in job chat either...
    expect(content).not.toContain('JOB_CONV_UNRELATED_ANSWER_unique8847');
    // ...it is delivered by the forced lookup, whatever the keyword overlap with the message
    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual({ type: 'function', function: { name: 'load_user_history' } });
    const answers = historyPayload(mockCreate).qna.map((q: any) => q.answer);
    expect(answers).toEqual(['JOB_CONV_UNRELATED_ANSWER_unique8847: I enjoy competitive archery and building model ships as hobbies']);
  });
});

// ---------------------------------------------------------------------------
// §5 RATE LIMIT — 429 body must explicitly state "50 messages per hour",
//    not a stale "20" limit, and must apply at exactly 50 messages/hour.
// ---------------------------------------------------------------------------

describe('§5 RATE LIMIT — 429 response copy', () => {
  it('returns HTTP 429 when exactly 50 user messages sent within the past hour', async () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      role: 'user' as const,
      content: `Message ${i}`,
      createdAt: new Date(),
    }));
    await ChatConversation.create({ userId: testUserId, title: 'Rate limit test', messages });

    const res = await request(testApp)
      .post('/api/chat')
      .send({ message: 'One more message' });

    expect(res.status).toBe(429);
  });

  it('429 error body mentions "50" — not a stale "20" limit', async () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      role: 'user' as const,
      content: `Msg ${i}`,
      createdAt: new Date(),
    }));
    await ChatConversation.create({ userId: testUserId, title: 'Rate limit body test', messages });

    const res = await request(testApp)
      .post('/api/chat')
      .send({ message: 'Over the limit' });

    expect(res.status).toBe(429);
    const body = res.body as { error?: string };
    expect(body.error).toBeDefined();
    // Contract §5: error must state 50, not a stale 20
    expect(body.error).toMatch(/50/);
    expect(body.error).not.toMatch(/\b20\b/);
    // Must mention time window
    expect(body.error).toMatch(/hour/i);
  });

  it('49 messages within the past hour does NOT trigger rate limit', async () => {
    const messages = Array.from({ length: 49 }, (_, i) => ({
      role: 'user' as const,
      content: `Msg ${i}`,
      createdAt: new Date(),
    }));
    await ChatConversation.create({ userId: testUserId, title: 'Under limit', messages });

    const res = await request(testApp)
      .post('/api/chat')
      .send({ message: 'Still within the limit' });

    expect(res.status).toBe(200);
  });

  it('50 messages older than one hour do NOT trigger rate limit (sliding window, not total count)', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const messages = Array.from({ length: 50 }, (_, i) => ({
      role: 'user' as const,
      content: `Old msg ${i}`,
      createdAt: twoHoursAgo,
    }));
    await ChatConversation.create({ userId: testUserId, title: 'Old messages', messages });

    const res = await request(testApp)
      .post('/api/chat')
      .send({ message: 'This is new and should succeed' });

    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// §6 BUDGET/DROP — when the whole history exceeds the lookup cap (default 24000 chars), the
//    payload drops the LEAST relevant items with a VISIBLE omitted list (titles + indexes),
//    never silently, and never half an answer.
//    65 answers x 2000 chars = 130000 chars >> cap.
// ---------------------------------------------------------------------------

describe('§6 BUDGET/DROP — omitted list for an oversized history', () => {
  it('lists omitted Q&A items visibly; kept items are complete; kept + omitted accounts for every answer', async () => {
    const PER_ANSWER_CHARS = 2000;
    const NUM_ENTRIES = 65;
    const qnaEntries = Array.from({ length: NUM_ENTRIES }, (_, i) => ({
      questionId: `q-budget-${i}`,
      answer: `BUDGET_ENTRY_${i}_${'B'.repeat(PER_ANSWER_CHARS - `BUDGET_ENTRY_${i}_`.length)}`,
      mode: 'text' as const,
      skipped: false,
    }));

    const user = await User.create({
      email: uniqueEmail('budget'),
      password: 'hashed',
      name: 'Budget User',
      resume: { skills: ['Go'] },
      qna: qnaEntries,
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Show me all my answers please');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const raw = historyToolMessage(mockCreate);
    const payload = JSON.parse(raw);

    // 1. The cap held (24000 default; bundle skeleton is small)
    expect(raw.length).toBeLessThanOrEqual(24000);

    // 2. Visible omission section, with titles and indexes
    expect(payload.omitted).toBeDefined();
    expect(payload.omitted.count).toBeGreaterThan(0);
    expect(payload.omitted.note).toMatch(/get_history_item/);
    expect(payload.omitted.items[0]).toMatchObject({ section: 'qna', title: expect.stringContaining('q-budget-') });

    // 3. Kept + omitted == all 65 answers: nothing vanished silently
    expect(payload.qna.length + payload.omitted.count).toBe(NUM_ENTRIES);
    expect(payload.qna.length).toBeGreaterThan(0);
    expect(payload.qna.length).toBeLessThan(NUM_ENTRIES);

    // 4. Entries that DO appear are complete (no mid-answer truncation)
    for (const kept of payload.qna) {
      expect(kept.answer).toBe(qnaEntries[kept.index].answer);
    }
  });

  it('under-budget history shows NO omitted section and all entries present', async () => {
    const answers = Array.from({ length: 10 }, (_, i) => ({
      questionId: `q-small-${i}`,
      answer: `SMALL_ENTRY_${i}_${'S'.repeat(350 - `SMALL_ENTRY_${i}_`.length)}`,
      mode: 'text' as const,
      skipped: false,
    }));

    const user = await User.create({
      email: uniqueEmail('small-budget'),
      password: 'hashed',
      name: 'Small Budget User',
      resume: { skills: ['JS'] },
      qna: answers,
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Tell me about my experience and background');

    const payload = historyPayload(mockCreate);
    expect(payload.omitted).toBeUndefined();
    expect(payload.qna.map((q: any) => q.answer)).toEqual(answers.map((a) => a.answer));
  });
});

// ---------------------------------------------------------------------------
// §6b REALISTIC BUDGET — a realistic full answered set (40 answers x ~300 chars) is fully
//     delivered with NO omitted section, and the LAST answer is present.
//     (Was 40 x 500 under the old 120000-char prompt budget. The lookup cap is 24000 chars
//     including JSON structure, so 40 x 500 now legitimately triggers the omitted list; that
//     path is covered in §6.)
// ---------------------------------------------------------------------------

describe('§6b REALISTIC BUDGET — full answered set delivered without omission', () => {
  it('40 answers x ~300 chars fully delivered; last-answer marker present; no omitted section', async () => {
    const NUM_ANSWERS = 40;
    const PER_ANSWER = 300;
    const LAST_ANSWER_MARK =
      'LAST_ANSWER_DISTINCTIVE_unique4492_deployed_realtime_event_streaming_pipeline_iot_telemetry';

    const answers = Array.from({ length: NUM_ANSWERS }, (_, i) => {
      if (i === NUM_ANSWERS - 1) {
        const padding = 'R'.repeat(Math.max(0, PER_ANSWER - LAST_ANSWER_MARK.length - 1));
        return { questionId: `q-realistic-${i}`, answer: `${LAST_ANSWER_MARK} ${padding}`, mode: 'text' as const, skipped: false };
      }
      const prefix = `REALISTIC_ENTRY_${i}_`;
      return {
        questionId: `q-realistic-${i}`,
        answer: `${prefix}${'R'.repeat(Math.max(0, PER_ANSWER - prefix.length))}`,
        mode: 'text' as const,
        skipped: false,
      };
    });

    const user = await User.create({
      email: uniqueEmail('realistic-full'),
      password: 'hashed',
      name: 'Realistic Full User',
      resume: { skills: ['TypeScript'] },
      qna: answers,
    });
    testUserId = user._id as mongoose.Types.ObjectId;
    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Tell me about my background and experience');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const payload = historyPayload(mockCreate);
    expect(payload.qna).toHaveLength(NUM_ANSWERS);
    for (let i = 0; i < NUM_ANSWERS; i++) {
      expect(payload.qna[i].answer).toBe(answers[i].answer);
    }
    expect(payload.qna[NUM_ANSWERS - 1].answer).toContain(LAST_ANSWER_MARK);
    expect(payload.omitted).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// §7 DATA PRECEDENCE — the system prompt must instruct the model that current
//    profile/Q&A data is authoritative and OUTRANKS saved memory entries when
//    they conflict.  We seed a user whose current Q&A contains a distinctive
//    true fact and whose ChatMemory holds a contradictory entry.  We then
//    assert that:
//      (a) the Q&A fact reaches the system prompt (in <user_qna_data>),
//      (b) the contradictory memory value also reaches the system prompt
//          (memory is still injected — we are not asserting it's hidden),
//      (c) the system prompt contains explicit precedence/authority language
//          telling the model to trust current profile data over saved memory /
//          earlier summaries when they conflict.
// ---------------------------------------------------------------------------

describe('§7 DATA PRECEDENCE — current Q&A outranks contradictory saved memory', () => {
  it('the lookup payload carries the Q&A fact, the prompt carries the contradictory memory AND explicit precedence language', async () => {
    // A distinctive fact present in current Q&A
    const QNA_FACT =
      'At Fearn I was the sole engineer alongside two non-technical co-founders on a platform for bulk operations on thousands of records';

    // A contradictory claim stored in ChatMemory
    const MEMORY_CONTRADICTION = 'Fearn is a healthcare hiring marketplace';

    const user = await User.create({
      email: uniqueEmail('precedence'),
      password: 'hashed',
      name: 'Precedence Test User',
      resume: { skills: ['TypeScript'], summary: 'Solo engineer at Fearn' },
      qna: [
        {
          questionId: 'preferred-ide',
          answer: QNA_FACT,
          mode: 'text',
          skipped: false,
        },
      ],
    });
    testUserId = user._id as mongoose.Types.ObjectId;

    // Seed contradictory memory for this user
    await ChatMemory.create({
      userId: testUserId,
      entries: [
        {
          key: 'company_fearn',
          value: MEMORY_CONTRADICTION,
          source: 'test-seed',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });

    queueHistoryLookup(mockCreate);

    await processMessage(testUserId.toString(), 'Tell me about my work experience');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const msgs = mockCreate.mock.calls[0][0].messages as any[];
    const sys = msgs.find((m: any) => m.role === 'system');
    expect(sys).toBeDefined();
    const content: string = sys.content;

    // (a) Current Q&A fact is in the lookup payload (what the model reads this turn)
    expect(historyPayload(mockCreate).qna[0].answer).toBe(QNA_FACT);

    // (b) Contradictory memory value is also present in the prompt (memory is still injected - not hidden)
    expect(content).toContain(MEMORY_CONTRADICTION);

    // (c) Explicit precedence language: only THIS turn's loaded data is authoritative, and memory / summaries /
    //     earlier assistant messages may be wrong.
    //     c1 is tied to the data-precedence bullet specifically (the unrelated bullet says "their correction is
    //     authoritative", which this regex does not match); c2 is the memory-may-be-wrong half.
    expect(content).toMatch(/Only the load_user_history result of THIS turn is authoritative/);
    expect(content).toMatch(/saved memory[^.]*may be wrong or outdated/i);
    //     c3 the memory list itself is labelled as subordinate to the loaded history
    expect(content).toMatch(/What I know about you \(may be outdated - the loaded history wins on any conflict\)/);
  });
});

// ---------------------------------------------------------------------------
// DISCLOSURE
// Files read (beyond the mock/helper patterns explicitly allowed in the brief):
//   - src/__tests__/chat.test.ts           (allowed: mock setup, model shapes, processMessage usage)
//   - src/__tests__/chat.job.test.ts       (read to learn job-conversation helper pattern and HTTP stack)
//   - src/__tests__/setup.ts               (MongoDB memory server setup — wiring only)
//   - src/models/User.ts                   (model shape — qna field, IUser interface)
//   - src/models/ChatConversation.ts       (model shape — contextType field)
//   - src/models/MatchRecord.ts            (model shape — for job-conversation helpers, first 60 lines)
//   - src/utils/questions.ts              (question catalog — to confirm which questionId maps to which text)
//   - src/types/Question.ts               (type definition only)
//   - src/types/AnsweredQuestion.ts        (type definition only)
//   - src/routes/chatRoutes.ts             (grep ^router. only — route paths)
//   - src/controllers/chatController.ts    (grep 429|rate|50 — confirmed "50 messages per hour" copy)
//   - src/services/chatService.ts          (grep ^export only — line numbers and function names, NO body)
//   - jest.config.ts                       (test configuration)
//
// None of these reads revealed the chatService implementation body.
// The chatService grep showed only export statement line numbers (851, 1023).
// No implementation logic was incidentally observed.
//
// The 429 error body copy "Rate limit exceeded. Maximum 50 messages per hour."
// was read from the controller, not the service — this informed §5's exact
// regex. No service implementation logic was exposed by that grep.
// ---------------------------------------------------------------------------
