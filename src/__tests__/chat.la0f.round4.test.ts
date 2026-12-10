// onlyjobs-la0f review round 4: per-item clipping is never silent, and a stalled completion is retried once.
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
import ChatConversation from '../models/ChatConversation';
import { processMessage } from '../services/chatService';
import { systemPromptOf, historyPayload, historyToolCallResponse, plainReply, queueHistoryLookup } from './chat.history.helpers';

const MockOpenAI = OpenAI as unknown as jest.Mock;
let mockCreate: jest.Mock;
let seq = 0;

const ENV_KEYS = ['CHAT_HISTORY_CAP_CHARS', 'CHAT_TURN_BUDGET_MS', 'CHAT_COMPLETION_TIMEOUT_MS', 'CHAT_RETRY_MIN_REMAINING_MS'] as const;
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
  return User.create({ email: `la0f-r4-${seq}-${Date.now()}@example.com`, password: 'hashed', name: `User ${seq}`, ...fields });
}

const MARKER = '[truncated - call get_history_item(section, index) for the full text]';
const TAIL_FACT = 'ZEPHYR-HIPAA-AUDIT-2019';
const longProject = `Clinic Bridge - ${'scheduling and intake work. '.repeat(320)}Final outcome: ${TAIL_FACT}.`; // ~9,000 chars

describe('per-item clipping is explicit (marker + truncated list) and the full text is fetchable', () => {
  it('a 9,000-char project: payload carries the marker, lists it in "truncated", and the tail fact is NOT in the payload', async () => {
    expect(longProject.length).toBeGreaterThan(8500);
    const user = await makeUser({ resume: { skills: ['Go'], projects: ['Short project', longProject] } });
    queueHistoryLookup(mockCreate);

    await processMessage(user._id as mongoose.Types.ObjectId, 'tell me about my projects');

    const p = historyPayload(mockCreate);
    const [short, long] = p.projects;
    expect(short.text).toBe('Short project');
    expect(short.text).not.toContain(MARKER);
    expect(long.text).toContain(MARKER);
    expect(long.text).not.toContain(TAIL_FACT);
    expect(p.truncated.items).toEqual([{ section: 'projects', index: 1, title: expect.stringContaining('Clinic Bridge') }]);
  });

  it('get_history_item returns the tail fact in full for the listed (section, index)', async () => {
    const user = await makeUser({ resume: { skills: ['Go'], projects: ['Short project', longProject] } });
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_item', type: 'function', function: { name: 'get_history_item', arguments: JSON.stringify({ section: 'projects', index: 1 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })
      .mockResolvedValueOnce(plainReply('done'));

    await processMessage(user._id as mongoose.Types.ObjectId, 'tell me about my projects');

    const msgs = mockCreate.mock.calls[2][0].messages as any[];
    const item = JSON.parse(msgs.find((m: any) => m.tool_call_id === 'tc_item').content);
    expect(item.text).toContain(TAIL_FACT);
    expect(item.text).not.toContain(MARKER);
  });

  it('an item longer than get_history_item\'s own bound is returned clipped WITH the marker', async () => {
    const huge = `Mega project ${'x'.repeat(25_000)} END`;
    const user = await makeUser({ resume: { skills: ['Go'], projects: [huge] } });
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_item', type: 'function', function: { name: 'get_history_item', arguments: JSON.stringify({ section: 'projects', index: 0 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })
      .mockResolvedValueOnce(plainReply('done'));

    await processMessage(user._id as mongoose.Types.ObjectId, 'hi');

    const msgs = mockCreate.mock.calls[2][0].messages as any[];
    const item = JSON.parse(msgs.find((m: any) => m.tool_call_id === 'tc_item').content);
    expect(item.text).toContain(MARKER);
    expect(item.text.endsWith(' END')).toBe(false);
  });

  it('a 9,000-char Q&A answer is marked, listed under section qna, and fetchable in full', async () => {
    const answer = `${'I enjoy building things. '.repeat(360)}Closing fact: ${TAIL_FACT}.`;
    const user = await makeUser({
      resume: { skills: ['Go'] },
      qna: [{ questionId: 'your-story', answer, mode: 'text', skipped: false }],
    });
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce(plainReply('ok'));
    await processMessage(user._id as mongoose.Types.ObjectId, 'my story');
    const p = historyPayload(mockCreate);
    expect(p.qna[0].answer).toContain(MARKER);
    expect(p.qna[0].answer).not.toContain(TAIL_FACT);
    expect(p.truncated.items).toHaveLength(1);
    expect(p.truncated.items[0]).toMatchObject({ section: 'qna', index: p.qna[0].index });

    mockCreate.mockReset();
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_item', type: 'function', function: { name: 'get_history_item', arguments: JSON.stringify({ section: 'qna', index: p.qna[0].index }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })
      .mockResolvedValueOnce(plainReply('done'));
    await processMessage(user._id as mongoose.Types.ObjectId, 'my story');
    const msgs = mockCreate.mock.calls[2][0].messages as any[];
    const item = JSON.parse(msgs.find((m: any) => m.tool_call_id === 'tc_item').content);
    expect(item.answer).toContain(TAIL_FACT);
  });

  it('no "truncated" key when nothing was clipped', async () => {
    const user = await makeUser({ resume: { skills: ['Go'], projects: ['Short project'] } });
    queueHistoryLookup(mockCreate);
    await processMessage(user._id as mongoose.Types.ObjectId, 'hi');
    expect(historyPayload(mockCreate).truncated).toBeUndefined();
  });
});

describe('a stalled completion is aborted and retried once', () => {
  const hang = (_b: any, opts: any) =>
    new Promise((_res, rej) => opts?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));

  it('first ANSWERING call hangs past its timeout, retry succeeds -> real reply; first signal aborted; both calls made', async () => {
    const user = await makeUser();
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '100';
    process.env.CHAT_TURN_BUDGET_MS = '5000';
    process.env.CHAT_RETRY_MIN_REMAINING_MS = '1000';
    const signals: AbortSignal[] = [];
    mockCreate.mockReset();
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockImplementationOnce((b: any, o: any) => { signals.push(o.signal); return hang(b, o); })
      .mockImplementationOnce(async (_b: any, o: any) => { signals.push(o.signal); return plainReply('real reply after retry'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    expect(r.reply).toBe('real reply after retry');
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('retrying once'))).toBe(true);
  });

  it('both attempts hang -> fixed message within the turn budget; both signals aborted; exactly one retry', async () => {
    const user = await makeUser();
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '100';
    process.env.CHAT_TURN_BUDGET_MS = '1500';
    process.env.CHAT_RETRY_MIN_REMAINING_MS = '1000';
    const signals: AbortSignal[] = [];
    mockCreate.mockReset();
    mockCreate.mockResolvedValueOnce(historyToolCallResponse);
    mockCreate.mockImplementation((b: any, o: any) => { signals.push(o.signal); return hang(b, o); });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const t0 = Date.now();
    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    expect(r.reply).toBe('That took too long, please try again.');
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(mockCreate).toHaveBeenCalledTimes(3); // lookup + hung attempt + ONE retry, no third
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('under the retry threshold of remaining budget: no retry, fixed message', async () => {
    const user = await makeUser();
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '100';
    process.env.CHAT_TURN_BUDGET_MS = '5000';
    process.env.CHAT_RETRY_MIN_REMAINING_MS = '60000'; // more than the whole budget
    mockCreate.mockReset();
    mockCreate.mockResolvedValueOnce(historyToolCallResponse);
    mockCreate.mockImplementation(hang);

    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    expect(r.reply).toBe('That took too long, please try again.');
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('default threshold is 20s: a 15s budget never retries', async () => {
    const user = await makeUser();
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '100';
    process.env.CHAT_TURN_BUDGET_MS = '15000';
    delete process.env.CHAT_RETRY_MIN_REMAINING_MS;
    mockCreate.mockReset();
    mockCreate.mockResolvedValueOnce(historyToolCallResponse);
    mockCreate.mockImplementation(hang);

    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'hello');

    expect(r.reply).toBe('That took too long, please try again.');
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('a non-timeout error on the first attempt propagates without retry', async () => {
    const user = await makeUser();
    process.env.CHAT_TURN_BUDGET_MS = '60000';
    mockCreate.mockReset();
    mockCreate.mockRejectedValue(new Error('401 bad key'));
    await expect(processMessage(user._id as mongoose.Types.ObjectId, 'hello')).rejects.toThrow('401 bad key');
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});

describe('system prompt: offers are statements, no unstated proportions, truncated items are fetched', () => {
  it('contains the statement-only offer rule, the quantifier ban and the truncated-item instruction', async () => {
    const user = await makeUser({ resume: { skills: ['Go'] } });
    queueHistoryLookup(mockCreate);
    await processMessage(user._id as mongoose.Types.ObjectId, 'hi');
    const prompt = systemPromptOf(mockCreate);
    expect(prompt).toMatch(/closing offer must be a STATEMENT, never a question/);
    expect(prompt).toContain('"most of my"');
    expect(prompt).toContain('"mainly"');
    expect(prompt).toContain('"primarily"');
    expect(prompt).toMatch(/"truncated" list, call get_history_item/);
    // drafting rule: no invented interests / motivations / goals / personality traits
    expect(prompt).toMatch(/Do not state the user's interests, motivations, goals or personality traits/);
    expect(prompt).toContain('"I\'m interested in applying this to health-tech roles"');
    expect(prompt).toContain('"careful, methodical hands"');
    expect(prompt).toMatch(/unless the loaded data or the user said them/);
  });
});

describe('the conversation-summary completion is abortable', () => {
  async function longConversation(userId: unknown) {
    const messages = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `old message ${i}`,
      createdAt: new Date(),
    }));
    return ChatConversation.create({ userId, title: 'long', messages });
  }
  const isSummaryCall = (c: any[]) => !c[0]?.tools;

  it('summary call hangs -> its signal is aborted when its timeout fires, and the turn returns within the budget', async () => {
    const user = await makeUser();
    const convo = await longConversation(user._id);
    process.env.CHAT_TURN_BUDGET_MS = '400'; // the summary timeout is capped by what is left of the budget
    const signals: AbortSignal[] = [];
    mockCreate.mockReset();
    mockCreate.mockImplementation((b: any, o: any) => {
      if (!b.tools) signals.push(o?.signal);
      return new Promise((_res, rej) => o?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    });

    const t0 = Date.now();
    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'next', String(convo._id));

    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.reply).toBe('That took too long, please try again.');
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0].aborted).toBe(true);
  });

  it('summary call fails -> its signal is aborted, the turn is NOT failed: first-message fallback context and a real reply', async () => {
    const user = await makeUser();
    const convo = await longConversation(user._id);
    process.env.CHAT_TURN_BUDGET_MS = '60000';
    const signals: AbortSignal[] = [];
    mockCreate.mockReset();
    mockCreate
      .mockImplementationOnce(async (_b: any, o: any) => { signals.push(o?.signal); throw new Error('summary 500'); })
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce(plainReply('answer despite summary failure'));

    const r = await processMessage(user._id as mongoose.Types.ObjectId, 'next', String(convo._id));

    expect(r.reply).toBe('answer despite summary failure');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0].aborted).toBe(true);
    const mainCall = mockCreate.mock.calls.find((c) => !isSummaryCall(c));
    const contents = (mainCall![0].messages as any[]).map((m) => String(m.content));
    expect(contents.some((c) => c.includes('Earlier in this conversation, the user initially asked: "old message 0"'))).toBe(true);
  });

  it('summary succeeds -> its signal is NOT aborted', async () => {
    const user = await makeUser();
    const convo = await longConversation(user._id);
    process.env.CHAT_TURN_BUDGET_MS = '60000';
    const signals: AbortSignal[] = [];
    mockCreate.mockReset();
    mockCreate
      .mockImplementationOnce(async (_b: any, o: any) => { signals.push(o?.signal); return plainReply('SUM-TEXT'); })
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce(plainReply('ok'));

    await processMessage(user._id as mongoose.Types.ObjectId, 'next', String(convo._id));

    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0].aborted).toBe(false);
  });
});
