// onlyjobs-la0f review round 2: whole-payload history cap, tool time counted in the turn budget, and the
// synthetic-lookup path when the bundle had omitted items. Mocked OpenAI; the history lookup itself is real.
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
import User from '../models/User';
import MatchRunLog from '../models/MatchRunLog';
import MatchRecord from '../models/MatchRecord';
import { processMessage } from '../services/chatService';
import { HISTORY_TOOL_CALL_ID, historyPayload, historyToolMessage, plainReply, queueHistoryLookup } from './chat.history.helpers';

const MockOpenAI = OpenAI as unknown as jest.Mock;
let mockCreate: jest.Mock;
let seq = 0;

const ENV_KEYS = ['CHAT_HISTORY_CAP_CHARS', 'CHAT_TURN_BUDGET_MS', 'CHAT_COMPLETION_TIMEOUT_MS'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  mockCreate = (MockOpenAI as any).__mockCreate as jest.Mock;
  mockCreate.mockReset();
  mockCreate.mockResolvedValue(plainReply('Test response'));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function makeUser(fields: Record<string, unknown> = {}) {
  seq++;
  return User.create({ email: `la0f-r2-${seq}-${Date.now()}@example.com`, password: 'hashed', name: `User ${seq}`, ...fields });
}

const toolCallsResponse = (calls: { id: string; name: string; args?: unknown }[]) => ({
  choices: [{
    message: {
      role: 'assistant' as const,
      content: null,
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    },
    finish_reason: 'tool_calls' as const,
  }],
});

describe('CHAT_HISTORY_CAP_CHARS bounds the WHOLE load_user_history payload', () => {
  it('50k-char learned preferences + 30k-char summary: payload is within the default cap and both fields carry an explicit [truncated] marker', async () => {
    const user = await makeUser({
      resume: {
        summary: 'S'.repeat(30_000),
        skills: ['Go'],
        projects: ['Clinic Bridge - patient scheduling for outpatient clinics (Harbor Health Network)'],
      },
      learnedPreferences: { insights: 'L'.repeat(50_000), lastUpdated: new Date(), feedbackCount: 1 },
    });
    queueHistoryLookup(mockCreate);

    await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    const raw = historyToolMessage(mockCreate);
    expect(raw.length).toBeLessThanOrEqual(24000); // documented default cap
    const p = historyPayload(mockCreate);
    expect(p.summary).toContain('[truncated]');
    expect(p.learnedPreferences).toContain('[truncated]');
    expect(p.summary.length).toBeLessThan(30_000);
    expect(p.learnedPreferences.length).toBeLessThan(50_000);
    // the real items are not sacrificed just because scalars were oversized
    expect(p.projects.map((x: any) => x.text)).toEqual(['Clinic Bridge - patient scheduling for outpatient clinics (Harbor Health Network)']);
    expect(p.omitted).toBeUndefined();
  });

  it('honours an explicit smaller cap too, and oversized skills / education arrays are bounded with a marker', async () => {
    const user = await makeUser({
      resume: {
        summary: 'S'.repeat(30_000),
        skills: Array.from({ length: 3000 }, (_, i) => `skill-number-${i}`),
        education: Array.from({ length: 500 }, (_, i) => `Degree ${i} at a very long named university for padding`),
        projects: ['Clinic Bridge - patient scheduling'],
      },
      learnedPreferences: { insights: 'L'.repeat(50_000), lastUpdated: new Date(), feedbackCount: 1 },
    });
    process.env.CHAT_HISTORY_CAP_CHARS = '8000';
    queueHistoryLookup(mockCreate);

    await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    expect(historyToolMessage(mockCreate).length).toBeLessThanOrEqual(8000);
    const p = historyPayload(mockCreate);
    expect(JSON.stringify(p.skills)).toContain('[truncated]');
    expect(JSON.stringify(p.education)).toContain('[truncated]');
  });

  it('a small profile under the cap is returned untouched (no marker, no clipping)', async () => {
    const user = await makeUser({ resume: { summary: 'Short summary', skills: ['Go', 'Node'] } });
    queueHistoryLookup(mockCreate);
    await processMessage(user._id as mongoose.Types.ObjectId, 'hello');
    const p = historyPayload(mockCreate);
    expect(p.summary).toBe('Short summary');
    expect(p.skills).toEqual(['Go', 'Node']);
    expect(historyToolMessage(mockCreate)).not.toContain('[truncated]');
  });
});

describe('the turn budget includes tool execution', () => {
  const TOO_LONG = 'That took too long, please try again.';

  it('three slow tool calls under a 1s budget: the turn stops with the fixed message, the third tool never starts', async () => {
    const user = await makeUser();
    process.env.CHAT_TURN_BUDGET_MS = '1000';
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '5000';
    // each get_match_run_logs takes ~600ms (empty logs -> fallback counts, which are slow)
    const findSpy = jest.spyOn(MatchRunLog, 'find');
    jest.spyOn(MatchRecord, 'countDocuments').mockImplementation((() => new Promise((r) => setTimeout(() => r(0), 600))) as any);
    mockCreate
      .mockResolvedValueOnce(toolCallsResponse([{ id: HISTORY_TOOL_CALL_ID, name: 'load_user_history' }]))
      .mockResolvedValueOnce(
        toolCallsResponse([
          { id: 't1', name: 'get_match_run_logs' },
          { id: 't2', name: 'get_match_run_logs' },
          { id: 't3', name: 'get_match_run_logs' },
        ])
      )
      .mockResolvedValue(plainReply('should never be produced'));

    const started = Date.now();
    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'how is matching going?');
    const elapsed = Date.now() - started;

    expect(r.reply).toBe(TOO_LONG);
    expect(elapsed).toBeLessThan(1500); // three sequential 600ms tools would take 1800ms+
    expect(findSpy).toHaveBeenCalledTimes(2); // third tool never started: the deadline was checked before it
    expect(mockCreate).toHaveBeenCalledTimes(2); // no third completion after the budget ran out
  }, 15000);

  it('a single tool slower than the whole remaining budget is cut off at the budget, not at 15s', async () => {
    const user = await makeUser();
    process.env.CHAT_TURN_BUDGET_MS = '700';
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '5000';
    jest.spyOn(MatchRecord, 'countDocuments').mockImplementation((() => new Promise((r) => setTimeout(() => r(0), 4000))) as any);
    mockCreate
      .mockResolvedValueOnce(toolCallsResponse([{ id: HISTORY_TOOL_CALL_ID, name: 'load_user_history' }]))
      .mockResolvedValueOnce(toolCallsResponse([{ id: 't1', name: 'get_match_run_logs' }]))
      .mockResolvedValue(plainReply('should never be produced'));

    const started = Date.now();
    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'how is matching going?');

    expect(r.reply).toBe(TOO_LONG);
    expect(Date.now() - started).toBeLessThan(2500);
  }, 15000);
});

describe('synthetic lookup when the model ignores the forced tool_choice, with omitted items', () => {
  it('runs the lookup itself; the follow-up can fetch an omitted item with get_history_item and its full text reaches the next completion', async () => {
    const projects = Array.from({ length: 12 }, (_, i) => `Project ${i} - ${'a long descriptive sentence about a side project. '.repeat(8)}FULLTEXT-END-${i}`);
    const user = await makeUser({ resume: { skills: ['Go'], projects } });
    process.env.CHAT_HISTORY_CAP_CHARS = '1500';
    // completion 1 ignores the forced tool; completion 2 (synthetic follow-up) fetches an omitted item; completion 3 answers.
    // Requests are snapshotted at call time because the messages array is appended to afterwards.
    const sent: any[] = [];
    let fetchedIndex = -1;
    mockCreate.mockReset();
    mockCreate.mockImplementation(async (body: any) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      if (sent.length === 1) return plainReply('answer without looking anything up');
      if (sent.length === 2) {
        const loaded = JSON.parse(sent[1].messages.find((m: any) => m.role === 'tool').content);
        fetchedIndex = loaded.omitted.items[0].index;
        return toolCallsResponse([{ id: 'fetch1', name: 'get_history_item', args: { section: 'projects', index: fetchedIndex } }]);
      }
      return plainReply('final grounded reply');
    });

    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'what projects do I have?');

    expect(r.reply).toBe('final grounded reply');
    expect(sent).toHaveLength(3);
    const followUpTools = sent[1].tools.map((t: any) => t.function.name);
    expect(followUpTools).toContain('get_history_item');
    expect(followUpTools).not.toContain('load_user_history');
    expect(sent[1].tool_choice).toBe('auto');
    expect(sent[2].tools.map((t: any) => t.function.name)).not.toContain('load_user_history');
    // the omitted item's full text was not in the bundle, and is in the next completion after the fetch
    const marker = new RegExp(`FULLTEXT-END-${fetchedIndex}(?!\\d)`);
    expect(JSON.stringify(sent[1].messages)).not.toMatch(marker);
    const fetched = sent[2].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'fetch1');
    expect(fetched.content).toContain(projects[fetchedIndex]);
    const msgs = sent[1].messages as any[];
    const tool = msgs.find((m: any) => m.role === 'tool');
    expect(tool).toBeDefined();
    const payload = JSON.parse(tool.content);
    expect(payload.omitted.count).toBeGreaterThan(0);
    expect(payload.omitted.items.length).toBe(payload.omitted.count);
    for (const it of payload.omitted.items) {
      expect(it.section).toBe('projects');
      expect(typeof it.title).toBe('string');
      expect(it.title).toMatch(/^Project \d+/);
    }
    // kept + omitted account for every project
    expect(payload.projects.length + payload.omitted.count).toBe(12);
    // the original (non-lookup) answer is not what the user receives
    expect(r.reply).not.toContain('without looking');
  });
});
