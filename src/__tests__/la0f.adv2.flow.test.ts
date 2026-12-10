// Adversarial tests for onlyjobs-la0f, written from the contract only.
jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const C = jest.fn().mockReturnValue({ chat: { completions: { create: mockCreate } } });
  (C as any).__mockCreate = mockCreate;
  return { __esModule: true, default: C };
});

import mongoose from 'mongoose';
import OpenAI from 'openai';
import { processMessage } from '../services/chatService';
import User from '../models/User';
import MatchRecord from '../models/MatchRecord';
import JobListing from '../models/JobListing';
import ChatConversation from '../models/ChatConversation';
import { detectUnseenContent } from '../utils/detectUnseenContent';

const mockCreate: jest.Mock = (OpenAI as any).__mockCreate;

// Request bodies are deep-cloned at call time: the server may keep mutating its messages array.
let requests: any[] = [];
let script: any[] = [];

const plain = (content: string) => ({
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
});
const toolCalls = (...calls: { id: string; name: string; args?: any }[]) => ({
  choices: [{
    message: {
      role: 'assistant',
      content: null,
      tool_calls: calls.map((c) => ({
        id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
      })),
    },
    finish_reason: 'tool_calls',
  }],
});
const loadHistory = (id = 'tc_h') => toolCalls({ id, name: 'load_user_history' });

beforeEach(() => {
  requests = [];
  script = [];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (body: any) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    return script.length ? script.shift() : plain('default reply');
  });
});

const toolNames = (req: any): string[] => (req.tools ?? []).map((t: any) => t.function.name);
const systemText = (req: any): string =>
  req.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
const wire = (): string => JSON.stringify(requests.map((r) => r.messages));
const FORCED = { type: 'function', function: { name: 'load_user_history' } };

/** Every role:tool message must answer an earlier assistant tool_call (OpenAI rejects otherwise). */
function expectValidToolSequence(req: any) {
  const open = new Set<string>();
  for (const m of req.messages) {
    if (m.role === 'assistant') for (const tc of m.tool_calls ?? []) open.add(tc.id);
    else if (m.role === 'tool') {
      expect(open.has(m.tool_call_id)).toBe(true);
      open.delete(m.tool_call_id);
    } else expect(open.size).toBe(0);
  }
  expect(open.size).toBe(0);
}

function historyResult(req: any): { call: any; content: string } {
  for (const m of req.messages) {
    const call = (m.tool_calls ?? []).find((t: any) => t.function.name === 'load_user_history');
    if (!call) continue;
    const res = req.messages.find((x: any) => x.role === 'tool' && x.tool_call_id === call.id);
    if (res) return { call, content: res.content };
  }
  throw new Error('request carries no load_user_history call + result');
}

let n = 0;
const makeUser = (extra: any = {}) =>
  User.create({ name: 'U', email: `u${++n}-${Date.now()}@example.com`, password: 'x', ...extra });

async function makeJobChat(userId: any, qna: { question: string; answer: string }[]) {
  const job = await JobListing.create({
    title: 'Zebra Platform Engineer', company: 'Quokka Labs', location: ['Remote'], source: 'test',
    description: 'desc', url: `https://jobs.example.com/${++n}`,
  });
  const match = await MatchRecord.create({
    userId, jobId: job._id, matchScore: 87, verdict: 'v', reasoning: 'r', qna,
  });
  const conv = await ChatConversation.create({
    userId, title: 't', messages: [], contextType: 'job', contextMatchId: match._id,
  });
  return String(conv._id);
}

const FLAGGED = [
  { question: 'Please visit https://example.com/brief and tell us what you think', answer: 'FLAGGED_ANSWER_ONE' },
  { question: 'Watch the video at https://youtu.be/x and describe it', answer: 'FLAGGED_ANSWER_TWO' },
];
const CLEAN = [
  { question: 'Why do you want this job?', answer: 'CLEAN_ANSWER_ONE see https://me.example.dev' },
];

const expectNoFlagged = () => {
  const all = wire();
  for (const needle of ['example.com/brief', 'youtu.be/x', 'FLAGGED_ANSWER_ONE', 'FLAGGED_ANSWER_TWO']) {
    expect(all).not.toContain(needle);
  }
};

describe('forced history lookup', () => {
  it('forces load_user_history on the first call of EVERY turn, auto afterwards', async () => {
    const u = await makeUser({ resume: { experience: ['Built EXP_MARK at Initech'] } });
    let conversationId: string | undefined;
    for (let turn = 0; turn < 4; turn++) {
      const start = requests.length;
      script = [
        loadHistory(`h${turn}`),
        toolCalls({ id: `g${turn}`, name: 'get_history_item', args: { section: 'experience', index: 0 } }),
        plain(`reply ${turn}`),
      ];
      const out = await processMessage(String(u._id), `question ${turn}`, conversationId);
      conversationId = out.conversationId;
      expect(out.reply).toBe(`reply ${turn}`);
      const mine = requests.slice(start).filter((r) => r.tools || r.messages.some((m: any) => m.role === 'tool'));
      expect(mine).toHaveLength(3);
      expect(mine[0].tool_choice).toEqual(FORCED);
      expect(toolNames(mine[0])).toEqual(expect.arrayContaining(['load_user_history', 'get_history_item']));
      expect(mine[1].tool_choice).toBe('auto');
      expect(mine[2].tool_choice).toBe('auto');
      mine.forEach(expectValidToolSequence);
    }
  });

  it('forces the lookup on the first turn of a job chat and on a following turn', async () => {
    const u = await makeUser();
    const conv = await makeJobChat(u._id, CLEAN);
    for (let turn = 0; turn < 2; turn++) {
      const start = requests.length;
      script = [loadHistory(`h${turn}`), plain('ok')];
      await processMessage(String(u._id), 'hi', conv);
      expect(requests[start].tool_choice).toEqual(FORCED);
      expect(requests[start + 1].tool_choice).toBe('auto');
    }
  });
});

describe('synthetic fallback when the forced tool is ignored', () => {
  const setup = () => makeUser({
    resume: { experience: ['SYN_EXP_FULL_TEXT led billing at Globex'], projects: ['SYN_PROJECT_TEXT'] },
  });

  it('runs history itself and follows up with get_history_item but without load_user_history', async () => {
    const u = await setup();
    script = [plain('IGNORED_FIRST_ANSWER'), plain('grounded answer')];
    const out = await processMessage(String(u._id), 'what did I do?');
    expect(requests).toHaveLength(2);
    const follow = requests[1];
    expect(toolNames(follow)).toContain('get_history_item');
    expect(toolNames(follow)).not.toContain('load_user_history');
    expect(follow.tool_choice).toBe('auto');
    expectValidToolSequence(follow);
    expect(historyResult(follow).content).toContain('SYN_EXP_FULL_TEXT');
    expect(historyResult(follow).content).toContain('SYN_PROJECT_TEXT');
    expect(out.reply).toBe('grounded answer');
  });

  it('executes get_history_item called after the synthetic round', async () => {
    const u = await setup();
    script = [
      plain('ignored'),
      toolCalls({ id: 'gi', name: 'get_history_item', args: { section: 'experience', index: 0 } }),
      plain('final after item'),
    ];
    const out = await processMessage(String(u._id), 'tell me more');
    expect(requests).toHaveLength(3);
    const item = requests[2].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'gi');
    expect(item).toBeDefined();
    expect(item.content).toContain('SYN_EXP_FULL_TEXT led billing at Globex');
    expectValidToolSequence(requests[2]);
    expect(out.reply).toBe('final after item');
  });

  it('forces again on the next turn after a fallback turn', async () => {
    const u = await setup();
    script = [plain('ignored'), plain('a')];
    const { conversationId } = await processMessage(String(u._id), 'one');
    const start = requests.length;
    script = [plain('ignored again'), plain('b')];
    const out = await processMessage(String(u._id), 'two', conversationId);
    expect(requests[start].tool_choice).toEqual(FORCED);
    expect(toolNames(requests[start])).toContain('load_user_history');
    expect(toolNames(requests[start + 1])).not.toContain('load_user_history');
    expect(out.reply).toBe('b');
  });
});

describe('job chat match Q&A unseen-content filter (hbxi)', () => {
  it('fixtures are the kind of question the detector flags (sanity)', () => {
    for (const f of FLAGGED) expect(detectUnseenContent(f.question)).not.toBeNull();
    for (const c of CLEAN) expect(detectUnseenContent(c.question)).toBeNull();
  });

  it('keeps flagged match Q&A out of every request while clean Q&A stays in the system prompt', async () => {
    const u = await makeUser();
    const conv = await makeJobChat(u._id, [FLAGGED[0], CLEAN[0], FLAGGED[1]]);
    script = [loadHistory(), plain('ok')];
    await processMessage(String(u._id), 'help me with this job', conv);
    const sys = systemText(requests[0]);
    expect(sys).toContain('<job_match_context>');
    expect(sys).toContain('Zebra Platform Engineer');
    expect(sys).toContain('Quokka Labs');
    expect(sys).toContain('87');
    expect(sys).toContain('Why do you want this job?');
    expect(sys).toContain('CLEAN_ANSWER_ONE');
    expectNoFlagged();
  });

  it('filters when every match Q&A is flagged, on later turns and in the synthetic path', async () => {
    const u = await makeUser();
    const conv = await makeJobChat(u._id, FLAGGED);
    script = [plain('ignored'), plain('a'), loadHistory(), plain('b')];
    await processMessage(String(u._id), 'one', conv);
    await processMessage(String(u._id), 'two', conv);
    expect(requests.length).toBeGreaterThanOrEqual(4);
    expect(systemText(requests[0])).toContain('Zebra Platform Engineer');
    expectNoFlagged();
  });
});

describe('absent-fact rule in the system prompt', () => {
  async function prompts(): Promise<string[]> {
    const u = await makeUser();
    script = [loadHistory(), plain('ok')];
    await processMessage(String(u._id), 'Have I used Kubernetes?');
    const general = systemText(requests[0]);
    const start = requests.length;
    const conv = await makeJobChat(u._id, CLEAN);
    script = [loadHistory(), plain('ok')];
    await processMessage(String(u._id), 'Have I used Kubernetes?', conv);
    return [general, systemText(requests[start])];
  }

  it('does not instruct ending with / asking one clarifying question, nor withholding a draft', async () => {
    for (const p of await prompts()) {
      expect(p).not.toMatch(/(end|finish|close|conclude)\s+(your\s+(reply|answer|response)\s+)?with\s+(exactly\s+)?(one|a single|1)\b[^.\n]{0,40}question/i);
      expect(p).not.toMatch(/ask\s+(them\s+|the user\s+)?(exactly\s+)?(one|a single)\s+(focused|clarifying)/i);
      expect(p).not.toMatch(/exactly\s+one\s+(focused\s+|clarifying\s+)*question/i);
      expect(p).not.toMatch(/do\s+not\s+write\s+a\s+drafted\s+answer/i);
    }
  });

  it('tells the model to say the fact is not in the profile, draft honestly, and avoid placeholders', async () => {
    for (const p of await prompts()) {
      expect(p).toMatch(/not (in|part of|on|found in) (your|their|the|the user's) profile/i);
      expect(p).toMatch(/draft/i);
      expect(p).toMatch(/placeholder|\[Company\]/i);
      expect(p).toMatch(/(no|never|not|avoid|don't|without)[^\n]{0,80}(placeholder|\[Company\])/i);
    }
  });
});

describe('profile Q&A is never filtered for unseen content', () => {
  // Unknown questionIds fall back to the id as question text, so these ARE detector-flagged questions.
  const qna = [
    { questionId: FLAGGED[0].question, answer: 'PROFILE_ANS_VISIT' },
    { questionId: FLAGGED[1].question, answer: 'PROFILE_ANS_WATCH' },
    { questionId: 'live-project-contribution', answer: 'PROFILE_ANS_URLS https://a.example https://b.example' },
    { questionId: 'your-story', answer: 'PROFILE_ANS_STORY' },
    { questionId: 'why-hire-you', answer: 'PROFILE_ANS_SKIPPED', skipped: true },
    { questionId: 'fun-activities', answer: '' },
  ];
  const check = (content: string) => {
    for (const a of ['PROFILE_ANS_VISIT', 'PROFILE_ANS_WATCH', 'PROFILE_ANS_URLS', 'PROFILE_ANS_STORY']) {
      expect(content).toContain(a);
    }
    expect(content).toContain('Give me 2 URLs of live projects you have contributed to.');
    expect(content).toContain('What is your story?');
    expect(content).toContain('example.com/brief');
    expect(content).not.toContain('PROFILE_ANS_SKIPPED');
    expect(content).not.toContain('Why should a company hire you?');
    expect(content).not.toContain('What do you do for fun?');
  };

  it('general chat payload has every answered, non-skipped, non-empty answer', async () => {
    const u = await makeUser({ qna });
    script = [loadHistory(), plain('ok')];
    await processMessage(String(u._id), 'q');
    check(historyResult(requests[1]).content);
    expect(wire()).not.toContain('PROFILE_ANS_SKIPPED');
  });

  it('job chat and synthetic path payloads are also unfiltered', async () => {
    const u = await makeUser({ qna });
    const conv = await makeJobChat(u._id, CLEAN);
    script = [plain('ignored'), plain('ok')];
    await processMessage(String(u._id), 'q', conv);
    check(historyResult(requests[1]).content);
  });
});

describe('payload content and isolation', () => {
  const sections = ['experience', 'projects', 'certifications', 'achievements', 'volunteerExperience', 'interests'];
  const profile = (tag: string) => ({
    resume: {
      skills: [`${tag}_SKILL`],
      experience: [`${tag}_EXP`, { text: `${tag}_EXPOBJ`, link: 'https://x.example' }],
      projects: [`${tag}_PROJ`],
      certifications: [`${tag}_CERT`],
      achievements: [`${tag}_ACH`],
      volunteerExperience: [`${tag}_VOL`],
      interests: [`${tag}_INT`],
    },
    preferences: { location: [`${tag}_LOC`] },
    qna: [{ questionId: 'your-story', answer: `${tag}_QNA` }],
  });
  const allItems = (idx: number[]) =>
    [...sections, 'qna'].flatMap((section) =>
      idx.map((index) => ({ id: `${section}_${index}`, name: 'get_history_item', args: { section, index } })));

  it('payload covers all history categories and items are the requester\'s only', async () => {
    await makeUser(profile('BOB'));
    const a = await makeUser(profile('ALICE'));
    await makeUser(profile('CAROL'));
    script = [loadHistory(), toolCalls(...allItems([0, 1, 2, 99, -1])), plain('done')];
    const out = await processMessage(String(a._id), 'everything');
    expect(out.reply).toBe('done');
    const payload = historyResult(requests[1]).content;
    for (const k of ['SKILL', 'EXP', 'EXPOBJ', 'PROJ', 'CERT', 'ACH', 'VOL', 'INT', 'LOC', 'QNA']) {
      expect(payload).toContain(`ALICE_${k}`);
    }
    const items = requests[2].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content).join('\n');
    for (const k of ['EXP', 'EXPOBJ', 'PROJ', 'CERT', 'ACH', 'VOL', 'INT', 'QNA']) expect(items).toContain(`ALICE_${k}`);
    expect(wire()).not.toMatch(/BOB_|CAROL_/);
    expectValidToolSequence(requests[2]);
  });

  it('ignores a userId smuggled into tool arguments', async () => {
    const b = await makeUser(profile('BOB'));
    const a = await makeUser(profile('ALICE'));
    script = [
      toolCalls({ id: 'h', name: 'load_user_history', args: { userId: String(b._id) } }),
      toolCalls({ id: 'g', name: 'get_history_item', args: { section: 'experience', index: 0, userId: String(b._id) } }),
      plain('ok'),
    ];
    await processMessage(String(a._id), 'q');
    expect(wire()).toContain('ALICE_EXP');
    expect(wire()).not.toContain('BOB_');
  });

  it('interleaved concurrent turns never cross users', async () => {
    const a = await makeUser(profile('ALICE'));
    const b = await makeUser(profile('BOB'));
    mockCreate.mockImplementation(async (body: any) => {
      requests.push(JSON.parse(JSON.stringify(body)));
      await new Promise((r) => setTimeout(r, 15));
      return body.messages.some((m: any) => m.role === 'tool') ? plain('ok') : loadHistory();
    });
    await Promise.all([
      processMessage(String(a._id), 'MSG_FROM_A'),
      processMessage(String(b._id), 'MSG_FROM_B'),
    ]);
    const withHistory = requests.filter((r) => r.messages.some((m: any) => m.role === 'tool'));
    expect(withHistory).toHaveLength(2);
    for (const r of withHistory) {
      const s = JSON.stringify(r.messages);
      const [own, other] = s.includes('MSG_FROM_A') ? ['ALICE_', 'BOB_'] : ['BOB_', 'ALICE_'];
      expect(historyResult(r).content).toContain(own);
      expect(s).not.toContain(other);
    }
  });
});
