// onlyjobs-la0f: the chat looks up the user's history before answering.
// Mocked OpenAI. The REAL history lookup runs against the in-memory Mongo (the lookup is the seam under test;
// it is never mocked).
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
import JobListing from '../models/JobListing';
import MatchRecord from '../models/MatchRecord';
import ChatConversation from '../models/ChatConversation';
import { processMessage } from '../services/chatService';
import { questions } from '../utils/questions';
import {
  HISTORY_TOOL_CALL_ID,
  historyToolCallResponse,
  plainReply,
  queueHistoryLookup,
  historyPayload,
  historyToolMessage,
  systemPromptOf,
} from './chat.history.helpers';

const MockOpenAI = OpenAI as unknown as jest.Mock;
let mockCreate: jest.Mock;
let userId: mongoose.Types.ObjectId;
let seq = 0;

const ENV_KEYS = ['GPT_MODEL', 'CHAT_HISTORY_CAP_CHARS', 'CHAT_COMPLETION_TIMEOUT_MS', 'CHAT_TURN_BUDGET_MS'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  mockCreate = (MockOpenAI as any).__mockCreate as jest.Mock;
  mockCreate.mockReset();
  mockCreate.mockResolvedValue(plainReply('Test response'));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function makeUser(fields: Record<string, unknown> = {}) {
  seq++;
  const user = await User.create({ email: `la0f-${seq}-${Date.now()}@example.com`, password: 'hashed', name: `User ${seq}`, ...fields });
  userId = user._id as mongoose.Types.ObjectId;
  return user;
}

const FORCED = { type: 'function', function: { name: 'load_user_history' } };

const filler = (i: number) =>
  `Side project number ${i} - a small weekend tool built with plain scripts and a notebook of ideas. ` +
  'It started as a personal itch, grew a handful of users, and taught me a lot about shipping small things. '.repeat(2);
const HEALTH =
  'Clinic Bridge - patient scheduling and intake platform for outpatient clinics (Harbor Health Network). ' +
  'Built the booking flow and the front-desk intake screens with Node and React, used daily by clinic staff. '.repeat(2);
const seventeenProjects = () => [...Array.from({ length: 16 }, (_, i) => filler(i)), HEALTH];

describe('forced lookup: first completion', () => {
  it('first completion of a turn is forced to exactly load_user_history; the next one is "auto"', async () => {
    await makeUser({ resume: { skills: ['Go'] } });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'Do I have healthcare experience?');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual(FORCED);
    expect(mockCreate.mock.calls[1][0].tool_choice).toBe('auto');
  });

  it('the forced tool is actually offered, and the other lookups remain available', async () => {
    await makeUser();
    await processMessage(userId.toString(), 'hi');
    const names = (mockCreate.mock.calls[0][0].tools as any[]).map((t) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['load_user_history', 'get_history_item', 'get_match_run_logs', 'get_match_statistics', 'get_successful_profiles_in_field', 'save_memory', 'update_memory']));
  });

  it('every new user turn is forced again (not just the first message of a conversation)', async () => {
    await makeUser();
    queueHistoryLookup(mockCreate);
    const first = await processMessage(userId.toString(), 'first message');
    queueHistoryLookup(mockCreate);
    await processMessage(userId.toString(), 'second message', first.conversationId);
    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual(FORCED);
    expect(mockCreate.mock.calls[2][0].tool_choice).toEqual(FORCED);
  });
});

/** Size of the whole bundle for this user (default cap), so a forcing cap can be derived from it. */
async function measureWholeBundle(): Promise<number> {
  queueHistoryLookup(mockCreate);
  await processMessage(userId.toString(), 'measure');
  const size = historyToolMessage(mockCreate).length;
  mockCreate.mockReset();
  mockCreate.mockResolvedValue(plainReply('Test response'));
  return size;
}

describe('bundle completeness and the cap', () => {
  it('returns experience, projects, Q&A, certifications, achievements, volunteer, education, languages, skills, preferences in one round', async () => {
    await makeUser({
      resume: {
        summary: 'Engineer',
        skills: ['Go'],
        experience: ['Role A', { text: 'Role B', link: 'https://example.test/b' }],
        projects: seventeenProjects(),
        education: ['BSc Example University'],
        certifications: ['CERT-ONE'],
        achievements: ['ACHIEVE-ONE'],
        volunteerExperience: ['VOLUNTEER-ONE'],
        languages: ['English', 'Hindi'],
        interests: ['sailing'],
      },
      qna: [{ questionId: 'your-story', answer: 'STORY-ANSWER', mode: 'text', skipped: false }],
    });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'hello');

    const p = historyPayload(mockCreate);
    expect(p.experience.map((e: any) => e.text)).toEqual(['Role A', 'Role B (https://example.test/b)']);
    expect(p.projects).toHaveLength(17);
    expect(p.projects[16].text).toBe(HEALTH);
    expect(p.certifications[0].text).toBe('CERT-ONE');
    expect(p.achievements[0].text).toBe('ACHIEVE-ONE');
    expect(p.volunteerExperience[0].text).toBe('VOLUNTEER-ONE');
    expect(p.education).toEqual(['BSc Example University']);
    expect(p.languages).toEqual(['English', 'Hindi']);
    expect(p.skills).toEqual(['Go']);
    expect(p.qna[0].answer).toBe('STORY-ANSWER');
    expect(p.omitted).toBeUndefined();
  });

  it('17 projects, healthcare only at index 16, forcing cap: the healthcare item survives and reaches the second completion', async () => {
    await makeUser({ resume: { summary: 'Engineer', skills: ['Go'], experience: ['Role A'], projects: seventeenProjects() } });
    process.env.CHAT_HISTORY_CAP_CHARS = String(Math.floor((await measureWholeBundle()) * 0.6));
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'Do you have any experience in healthcare or health clinics?');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const p = historyPayload(mockCreate);
    expect(historyToolMessage(mockCreate).length).toBeLessThanOrEqual(Number(process.env.CHAT_HISTORY_CAP_CHARS));
    expect(p.omitted).toBeDefined();
    expect(p.omitted.count).toBeGreaterThan(0);
    // the cap really forced dropping, and the relevant item is among the survivors
    expect(p.projects.length).toBeLessThan(17);
    expect(p.projects.map((x: any) => x.text)).toContain(HEALTH);
    expect(p.projects.find((x: any) => x.text === HEALTH).index).toBe(16);
    // dropped items are listed by title + index so they can be fetched
    expect(p.omitted.items.length).toBe(p.omitted.count);
    expect(p.omitted.items[0]).toEqual(expect.objectContaining({ section: expect.any(String), index: expect.any(Number), title: expect.any(String) }));
    expect(p.omitted.items.map((i: any) => i.title).join('|')).toContain('Side project number');
  });

  it('terse follow-up ("dude look at my profile man"): the PREVIOUS user message drives relevance, so the healthcare item still survives', async () => {
    await makeUser({ resume: { summary: 'Engineer', skills: ['Go'], experience: ['Role A'], projects: seventeenProjects() } });
    process.env.CHAT_HISTORY_CAP_CHARS = String(Math.floor((await measureWholeBundle()) * 0.6));
    const first = await processMessage(userId.toString(), 'Tell me about your experience in healthcare clinics');
    mockCreate.mockClear();
    mockCreate.mockReset();
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'dude look at my profile man', first.conversationId);

    expect(historyPayload(mockCreate).projects.map((x: any) => x.text)).toContain(HEALTH);
  });

  it('items are never dropped from the START of an array just for being early: with no relevance signal the dropped set is not "the first N"', async () => {
    await makeUser({ resume: { summary: 'x', skills: ['Go'], projects: seventeenProjects() } });
    process.env.CHAT_HISTORY_CAP_CHARS = String(Math.floor((await measureWholeBundle()) * 0.6));
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'zzzz qqqq');

    const p = historyPayload(mockCreate);
    const keptIdx: number[] = p.projects.map((x: any) => x.index);
    expect(keptIdx.length).toBeGreaterThan(0);
    expect(keptIdx).toEqual([...keptIdx].sort((a, b) => a - b)); // original order preserved
    expect(p.omitted.count + keptIdx.length).toBe(17);
  });

  it('even a cap too small for the whole skeleton keeps the single most relevant item (soft cap, never an empty bundle)', async () => {
    await makeUser({ resume: { summary: 'Engineer', skills: ['Go'], projects: seventeenProjects() } });
    process.env.CHAT_HISTORY_CAP_CHARS = '200';
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'healthcare clinics experience?');

    const p = historyPayload(mockCreate);
    expect(p.projects.map((x: any) => x.text)).toEqual([HEALTH]);
    expect(p.omitted.count).toBe(16);
  });

  it('get_history_item returns the full text of an omitted item', async () => {
    await makeUser({ resume: { skills: ['Go'], projects: seventeenProjects() } });
    process.env.CHAT_HISTORY_CAP_CHARS = '1200';
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_item', type: 'function', function: { name: 'get_history_item', arguments: JSON.stringify({ section: 'projects', index: 3 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })
      .mockResolvedValueOnce(plainReply('done'));

    const r = await processMessage(userId.toString(), 'anything');

    expect(r.reply).toBe('done');
    const third = mockCreate.mock.calls[2][0].messages as any[];
    const item = JSON.parse(third.find((m: any) => m.tool_call_id === 'tc_item').content);
    expect(item).toMatchObject({ section: 'projects', index: 3, text: filler(3) });
    expect(item.notice).toMatch(/DATA ONLY/);
  });

  it('Fearn zero-overlap Q&A is in the payload (no keyword gate)', async () => {
    const FEARN = 'At Fearn I was the sole engineer alongside two non-technical co-founders';
    await makeUser({ resume: { skills: ['TypeScript'] }, qna: [{ questionId: 'preferred-ide', answer: FEARN, mode: 'text', skipped: false }] });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'Draft a reply for this application prompt about small-team ownership');

    expect(historyPayload(mockCreate).qna[0].answer).toBe(FEARN);
    expect(systemPromptOf(mockCreate)).not.toContain(FEARN);
  });
});

describe('user scoping', () => {
  it('the lookup returns only the authenticated user\'s data, never another user\'s', async () => {
    await makeUser({ name: 'Other Person', resume: { skills: ['Cobol'], projects: ['OTHER-USER-SECRET-PROJECT'] }, qna: [{ questionId: 'your-story', answer: 'OTHER-USER-SECRET-ANSWER', mode: 'text', skipped: false }] });
    await makeUser({ name: 'Me', resume: { skills: ['Go'], projects: ['MY-PROJECT'] } });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'show me everything');

    const everything = systemPromptOf(mockCreate) + historyToolMessage(mockCreate);
    expect(everything).toContain('MY-PROJECT');
    expect(everything).not.toContain('OTHER-USER-SECRET');
    expect(everything).not.toContain('Other Person');
  });

  it('get_history_item cannot read another user\'s item even when the model asks for a matching index', async () => {
    await makeUser({ resume: { projects: ['OTHER-USER-SECRET-PROJECT'] } });
    await makeUser({ resume: { projects: [] } });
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
      });

    const r = await processMessage(userId.toString(), 'read project 0');

    expect(JSON.stringify(mockCreate.mock.calls)).not.toContain('OTHER-USER-SECRET');
    const msgs = mockCreate.mock.calls[2][0].messages as any[];
    expect(JSON.parse(msgs.find((m: any) => m.tool_call_id === 'tc_item').content).error).toBeTruthy();
    expect(r.reply).not.toMatch(/couldn't load your profile/i);
  });
});

describe('failure handling', () => {
  it('lookup error -> fixed user-visible failure string, never model text; the model is not asked to improvise', async () => {
    // no user document exists for this id, so the lookup throws
    userId = new mongoose.Types.ObjectId();
    mockCreate.mockResolvedValueOnce(historyToolCallResponse).mockResolvedValue(plainReply('Sure - you have no experience in that.'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const r = await processMessage(userId.toString(), 'Do I have healthcare experience?');
    errSpy.mockRestore();

    expect(r.reply).toBe("I couldn't load your profile just now, so I can't answer reliably. Please try again in a moment.");
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const saved = await ChatConversation.findById(r.conversationId);
    expect(saved!.messages.at(-1)!.content).toBe(r.reply);
  });

  it('get_history_item with bad arguments returns an error result to the model and the turn continues', async () => {
    await makeUser();
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_bad', type: 'function', function: { name: 'get_history_item', arguments: JSON.stringify({ section: 'password', index: -1 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      });
    const r = await processMessage(userId.toString(), 'x');
    const msgs = mockCreate.mock.calls[2][0].messages as any[];
    expect(JSON.parse(msgs.find((m: any) => m.tool_call_id === 'tc_bad').content).error).toBeTruthy();
    expect(r.reply).toBe('Test response');
  });

  it('non-lookup tool errors are still handed back to the model as an error result (old behaviour kept)', async () => {
    await makeUser();
    mockCreate
      .mockResolvedValueOnce(historyToolCallResponse)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'tc_unknown', type: 'function', function: { name: 'get_successful_profiles_in_field', arguments: '{not json' } }],
          },
          finish_reason: 'tool_calls',
        }],
      })
      .mockResolvedValueOnce(plainReply('recovered'));

    const r = await processMessage(userId.toString(), 'compare me');

    expect(r.reply).toBe('recovered');
    const last = mockCreate.mock.calls[2][0].messages as any[];
    expect(JSON.parse(last.find((m: any) => m.tool_call_id === 'tc_unknown').content).error).toMatch(/Tool execution failed/);
  });

  it('completion timeout -> fixed "took too long" message, and the in-flight OpenAI call is aborted', async () => {
    await makeUser();
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '60';
    process.env.CHAT_TURN_BUDGET_MS = '5000'; // under the 20s retry threshold: no retry
    let signal: AbortSignal | undefined;
    mockCreate.mockImplementation((_body: any, opts: any) => {
      signal = opts?.signal;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    const r = await processMessage(userId.toString(), 'hello');

    expect(r.reply).toBe('That took too long, please try again.');
    expect(signal).toBeDefined();
    expect(signal!.aborted).toBe(true);
    const saved = await ChatConversation.findById(r.conversationId);
    expect(saved!.messages.at(-1)!.content).toBe(r.reply);
  });

  it('timeout AFTER the forced lookup also returns the fixed message (not an empty or model-invented reply)', async () => {
    await makeUser({ resume: { skills: ['Go'] } });
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '60';
    process.env.CHAT_TURN_BUDGET_MS = '5000'; // under the 20s retry threshold: no retry
    mockCreate.mockResolvedValueOnce(historyToolCallResponse);
    mockCreate.mockImplementationOnce((_b: any, opts: any) => new Promise((_res, rej) => opts?.signal?.addEventListener('abort', () => rej(new Error('aborted')))));

    const r = await processMessage(userId.toString(), 'hello');

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(r.reply).toBe('That took too long, please try again.');
  });

  it('a non-timeout OpenAI error still propagates (controller maps it to a 500, unchanged)', async () => {
    await makeUser();
    mockCreate.mockRejectedValue(new Error('401 bad key'));
    await expect(processMessage(userId.toString(), 'hello')).rejects.toThrow('401 bad key');
  });

  it('the overall turn budget is enforced across iterations', async () => {
    await makeUser();
    process.env.CHAT_TURN_BUDGET_MS = '150';
    process.env.CHAT_COMPLETION_TIMEOUT_MS = '5000';
    mockCreate.mockImplementation((_b: any, opts: any) => new Promise((_res, rej) => opts?.signal?.addEventListener('abort', () => rej(new Error('aborted')))));

    const started = Date.now();
    const r = await processMessage(userId.toString(), 'hello');

    expect(r.reply).toBe('That took too long, please try again.');
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe('job chat', () => {
  it('keeps <job_match_context> in the system prompt AND gets the full history bundle', async () => {
    await makeUser({ resume: { skills: ['Go'], projects: seventeenProjects() }, qna: [{ questionId: 'your-story', answer: 'JOB-CHAT-QNA-ANSWER', mode: 'text', skipped: false }] });
    const job = await JobListing.create({
      title: 'Platform Engineer', company: 'Acme Corp', location: ['Remote'], tags: [], source: 'linkedin',
      description: 'Build platform tooling.', url: 'https://acme.example.test/jobs/1', postedDate: new Date(),
    });
    const match = await MatchRecord.create({
      userId, jobId: job._id, matchScore: 77, verdict: 'Good Match', reasoning: 'Solid fit.', freshness: 'Fresh', skipped: false, applied: null,
    });
    const convo = await ChatConversation.create({ userId, title: '', messages: [], contextType: 'job', contextMatchId: match._id });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'Do I have healthcare experience for this role?', String(convo._id));

    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual(FORCED);
    const sys = systemPromptOf(mockCreate);
    expect(sys).toContain('<job_match_context>');
    expect(sys).toContain('Platform Engineer');
    expect(sys).not.toContain('JOB-CHAT-QNA-ANSWER');
    const p = historyPayload(mockCreate);
    expect(p.projects.map((x: any) => x.text)).toContain(HEALTH);
    expect(p.qna[0].answer).toBe('JOB-CHAT-QNA-ANSWER');
  });

  it('a job conversation whose match belongs to someone else is still rejected before any OpenAI call', async () => {
    await makeUser();
    const other = new mongoose.Types.ObjectId();
    const job = await JobListing.create({
      title: 'T', company: 'C', location: ['Remote'], tags: [], source: 'linkedin', description: 'd', url: 'https://x.example.test/1', postedDate: new Date(),
    });
    const foreign = await MatchRecord.create({ userId: other, jobId: job._id, matchScore: 50, verdict: 'ok', reasoning: 'r', freshness: 'Fresh', skipped: false, applied: null });
    const convo = await ChatConversation.create({ userId, title: '', messages: [], contextType: 'job', contextMatchId: foreign._id });

    await expect(processMessage(userId.toString(), 'hi', String(convo._id))).rejects.toThrow('Match not found');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('reasoning_effort allow-list', () => {
  const effortFor = async (model: string | undefined) => {
    if (model === undefined) delete process.env.GPT_MODEL;
    else process.env.GPT_MODEL = model;
    mockCreate.mockClear();
    await makeUser();
    await processMessage(userId.toString(), 'hi');
    return mockCreate.mock.calls[0][0];
  };

  it.each([['gpt-5-mini'], ['gpt-5'], ['o3-mini'], ['o4-mini']])('%s gets reasoning_effort "medium"', async (model) => {
    expect((await effortFor(model)).reasoning_effort).toBe('medium');
  });

  it('default model (GPT_MODEL unset => gpt-5-mini) gets reasoning_effort "medium"', async () => {
    const args = await effortFor(undefined);
    expect(args.model).toBe('gpt-5-mini');
    expect(args.reasoning_effort).toBe('medium');
  });

  it.each([['gpt-4o-mini'], ['gpt-4.1'], ['gpt-5-chat-latest'], ['gpt-adversarial-model-sentinel']])('%s does NOT get reasoning_effort', async (model) => {
    expect(await effortFor(model)).not.toHaveProperty('reasoning_effort');
  });

  it('every completion in a multi-round turn carries reasoning_effort, and none carries sampling params', async () => {
    process.env.GPT_MODEL = 'gpt-5-mini';
    await makeUser();
    queueHistoryLookup(mockCreate);
    await processMessage(userId.toString(), 'hi');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    for (const [body] of mockCreate.mock.calls) {
      expect(body.reasoning_effort).toBe('medium');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
    }
  });

  it('the conversation-summary call has NO reasoning_effort (summarizeOlderMessages untouched)', async () => {
    process.env.GPT_MODEL = 'gpt-5-mini';
    await makeUser();
    const messages = Array.from({ length: 24 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `message ${i}`, createdAt: new Date() }));
    const convo = await ChatConversation.create({ userId, title: 't', messages });
    mockCreate.mockImplementation(async (body: any) => {
      const sys = body.messages[0].content as string;
      return sys.startsWith('Summarize this conversation') ? plainReply('SUMMARY TEXT') : plainReply('main reply');
    });

    await processMessage(userId.toString(), 'another message', String(convo._id));

    const summaryCall = mockCreate.mock.calls.find(([b]) => (b.messages[0].content as string).startsWith('Summarize this conversation'));
    const mainCall = mockCreate.mock.calls.find(([b]) => !(b.messages[0].content as string).startsWith('Summarize this conversation'));
    expect(summaryCall).toBeDefined();
    expect(summaryCall![0]).not.toHaveProperty('reasoning_effort');
    expect(summaryCall![0]).not.toHaveProperty('tool_choice');
    expect(mainCall![0].reasoning_effort).toBe('medium');
    expect(mainCall![0].tool_choice).toEqual(FORCED);
  });
});

describe('system prompt contract', () => {
  it('states that only THIS turn\'s lookup is authoritative over earlier messages, summaries and memory', async () => {
    await makeUser();
    await processMessage(userId.toString(), 'hi');
    const sys = systemPromptOf(mockCreate);
    expect(sys).toMatch(/Only the load_user_history result of THIS turn is authoritative/);
    expect(sys).toMatch(/Earlier assistant messages, conversation summaries and saved memory/);
  });

  it('absent fact: honest draft that says it is not in the profile, no question, no placeholders; does not mention the removed tool', async () => {
    await makeUser();
    await processMessage(userId.toString(), 'hi');
    const sys = systemPromptOf(mockCreate);
    expect(sys).toMatch(/say plainly that it is not in their profile/);
    expect(sys).toMatch(/honest draft answer that does not claim or imply that experience/);
    expect(sys).toMatch(/never assert that they are equivalent to, or transfer to, the missing topic/);
    expect(sys).toMatch(/Ask NO questions/);
    expect(sys).toMatch(/Never write placeholders/);
    expect(sys).toMatch(/write around it/);
    // no instruction may still require a question in the absent case
    expect(sys).not.toMatch(/exactly ONE|focused question|ask one question|question is required/i);
    // kept rules
    expect(sys).toMatch(/If the lookup fails, say the lookup failed/);
    expect(sys).toMatch(/user's own correction in this conversation is authoritative/);
    expect(sys).not.toContain('get_user_profile_summary');
  });

  it('exposes the index (counts per section, job titles) but not the section bodies', async () => {
    await makeUser({
      name: 'Index Person',
      resume: { summary: 'S', skills: Array.from({ length: 20 }, (_, i) => `sk${i}`), experience: ['Lead at Alpha Co', 'Dev at Beta Co'], projects: seventeenProjects(), certifications: ['CERT-ONE'] },
    });
    await processMessage(userId.toString(), 'hi');
    const sys = systemPromptOf(mockCreate);
    expect(sys).toContain('Current/most recent role: Lead at Alpha Co');
    expect(sys).toContain('2 experience entries (Lead at Alpha Co; Dev at Beta Co)');
    expect(sys).toContain('17 projects');
    expect(sys).toContain('1 certifications');
    expect(sys).toContain('sk14');
    expect(sys).not.toContain('sk15');
    expect(sys).not.toContain('Clinic Bridge');
    expect(sys).not.toContain('CERT-ONE');
  });
});

describe('turn logging', () => {
  it('logs one summary line per turn with completions, tool calls, tokens, cost and latency', async () => {
    await makeUser();
    mockCreate
      .mockResolvedValueOnce({ ...historyToolCallResponse, usage: { prompt_tokens: 1000, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 150 } } })
      .mockResolvedValueOnce({ ...plainReply('ok'), usage: { prompt_tokens: 3000, completion_tokens: 400, completion_tokens_details: { reasoning_tokens: 300 } } });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await processMessage(userId.toString(), 'hello');
    const lines = logSpy.mock.calls.map((a) => a.join(' ')).filter((l) => l.startsWith('[Chat] turn '));
    logSpy.mockRestore();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('outcome=ok');
    expect(lines[0]).toContain('completions=2');
    expect(lines[0]).toContain('toolCalls=1');
    expect(lines[0]).toContain('promptTokens=4000');
    expect(lines[0]).toContain('completionTokens=600');
    expect(lines[0]).toContain('reasoningTokens=450');
    // 4000 * $0.25/1M + 600 * $2/1M = $0.0022
    expect(lines[0]).toContain('estCostUsd=0.00220');
    expect(lines[0]).toMatch(/latencyMs=\d+/);
    expect(HISTORY_TOOL_CALL_ID).toBe('tc_history');
  });

  it.each([
    ['gpt-4o-mini', '0.00090'],
    ['gpt-5', '0.01250'],
  ])('prices the estimate per model (%s)', async (model, cost) => {
    await makeUser();
    process.env.GPT_MODEL = model;
    mockCreate
      .mockResolvedValueOnce({ ...historyToolCallResponse, usage: { prompt_tokens: 1000, completion_tokens: 0 } })
      .mockResolvedValueOnce({ ...plainReply('ok'), usage: { prompt_tokens: 1000, completion_tokens: 1000 } });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await processMessage(userId.toString(), 'hello');
    const lines = logSpy.mock.calls.map((a) => a.join(' ')).filter((l) => l.startsWith('[Chat] turn '));
    logSpy.mockRestore();
    // 2000 prompt + 1000 completion tokens at the model's list prices
    expect(lines[0]).toContain(`estCostUsd=${cost}`);
  });

  it('an unknown model logs "price unknown" instead of a number', async () => {
    await makeUser();
    process.env.GPT_MODEL = 'some-future-model';
    mockCreate.mockResolvedValueOnce(historyToolCallResponse).mockResolvedValueOnce(plainReply('ok'));
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await processMessage(userId.toString(), 'hello');
    const lines = logSpy.mock.calls.map((a) => a.join(' ')).filter((l) => l.startsWith('[Chat] turn '));
    logSpy.mockRestore();
    expect(lines[0]).toContain('estCostUsd=price unknown');
  });
});

describe('profile Q&A is not filtered for unseen content (that filter is for job-match Q&A only)', () => {
  it('an answer to a catalog question that mentions URLs (live-project-contribution) is in the load_user_history payload', async () => {
    const catalog = questions.find((q) => q.id === 'live-project-contribution')!;
    expect(catalog.question).toMatch(/URL|link/i); // otherwise this test proves nothing
    await makeUser({
      qna: [{ questionId: catalog.id, answer: 'LIVE-PROJECT-ANSWER-MARK https://clinic.example.test', mode: 'text', skipped: false }],
    });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'what have I shipped?');

    const p = historyPayload(mockCreate);
    expect(p.qna).toHaveLength(1);
    expect(p.qna[0].question).toBe(catalog.question);
    expect(p.qna[0].answer).toContain('LIVE-PROJECT-ANSWER-MARK');
  });

  // No catalog question trips the detector today, so use a non-catalog id (shown to the model as the question text)
  // that does: it must still be loaded and fetchable.
  it('a profile answer whose question text WOULD be flagged is still loaded', async () => {
    const flagged = 'Please visit https://example.com/brief and tell us what you think';
    await makeUser({ qna: [{ questionId: flagged, answer: 'PROFILE-ANSWER-MARK', mode: 'text', skipped: false }] });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'hello');

    expect(historyPayload(mockCreate).qna.map((x: any) => x.answer)).toEqual(['PROFILE-ANSWER-MARK']);
  });
});

describe('job chat: match Q&A about content the model never saw', () => {
  it('flagged question and its answer are absent from the system prompt; the clean Q&A and job fields are present', async () => {
    await makeUser();
    const job = await JobListing.create({
      title: 'Staff Zebra Wrangler',
      company: 'Acme-ZZ-Corp',
      location: ['Remote'],
      source: 'test',
      description: 'Wrangle zebras.',
      url: `https://example.com/jobs/zebra-${Date.now()}`,
    });
    const flagged = 'Please visit https://example.com/brief and tell us what you think';
    const match = await MatchRecord.create({
      userId,
      jobId: job._id,
      matchScore: 77,
      verdict: 'Good',
      reasoning: 'r',
      qna: [
        { question: flagged, answer: 'FLAGGED-ANSWER-MARK', createdAt: new Date() },
        { question: 'Why do you want this role?', answer: 'CLEAN-ANSWER-MARK', createdAt: new Date() },
      ],
    });
    const convo = await ChatConversation.create({ userId, title: 'j', contextType: 'job', contextMatchId: match._id, messages: [] });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'help me with this application', String(convo._id));

    const sys = systemPromptOf(mockCreate);
    expect(sys).not.toContain('FLAGGED-ANSWER-MARK');
    expect(sys).not.toContain(flagged);
    expect(sys).toContain('CLEAN-ANSWER-MARK');
    expect(sys).toContain('Staff Zebra Wrangler');
    expect(sys).toContain('Acme-ZZ-Corp');
  });
});

describe('owner shape: earlier mistaken assistant turns, then "look at my profile"', () => {
  it('the lookup is forced again and the healthcare project reaches the completion that answers', async () => {
    await makeUser({ resume: { skills: ['Go'], projects: seventeenProjects() } });
    const convo = await ChatConversation.create({
      userId,
      title: 't',
      messages: [
        { role: 'user', content: 'Tell us about your experience in the healthcare space.', createdAt: new Date() },
        { role: 'assistant', content: 'Which healthcare project would you like me to write about?', createdAt: new Date() },
        { role: 'user', content: 'the healthcare one', createdAt: new Date() },
        { role: 'assistant', content: 'At [Company], I worked on [project] for healthcare users.', createdAt: new Date() },
      ],
    });
    queueHistoryLookup(mockCreate);

    await processMessage(userId.toString(), 'dude look at my profile man', String(convo._id));

    expect(mockCreate.mock.calls[0][0].tool_choice).toEqual(FORCED);
    const sent = (mockCreate.mock.calls[1][0].messages as any[]).map((m) => m.content);
    expect(sent).toContain('At [Company], I worked on [project] for healthcare users.');
    expect(historyPayload(mockCreate).projects.map((x: any) => x.text)).toContain(HEALTH);
  });
});
