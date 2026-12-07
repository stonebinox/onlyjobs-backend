jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const MockConstructor = jest.fn().mockReturnValue({ chat: { completions: { create: mockCreate } } });
  (MockConstructor as any).__mockCreate = mockCreate;
  return { __esModule: true, default: MockConstructor };
});
jest.mock('../middleware/authMiddleware', () => ({ protect: (_q: any, _s: any, n: any) => n() }));

import OpenAI from 'openai';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import MatchRecord from '../models/MatchRecord';
import JobListing from '../models/JobListing';
import User from '../models/User';
import userRoutes from '../routes/userRoutes';
import chatRoutes from '../routes/chatRoutes';
import { getAnswerComposerInstructions } from '../utils/getAnswerComposerInstructions';

const mockCreate = (OpenAI as any).__mockCreate as jest.Mock;
const HEADING = "## Applicant's notes on content you have not seen";
const OWNER_Q = 'please visit xyz.com/some-slug and tell us what you think';
const NORMAL_Q = 'What is your experience with React?';

let uid: mongoose.Types.ObjectId;
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = { id: uid.toString(), _id: uid }; next(); });
app.use('/api/users', userRoutes);
app.use('/api/chat', chatRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(res.statusCode !== 200 ? res.statusCode : 500).json({ error: err.message });
});

const reply = (content: string) => ({
  choices: [{ message: { role: 'assistant', content, tool_calls: undefined }, finish_reason: 'stop' }],
});

beforeEach(async () => {
  uid = new mongoose.Types.ObjectId();
  mockCreate.mockReset();
  mockCreate.mockResolvedValue(reply('Generated answer text'));
  await User.create({ _id: uid, name: 'T', email: `t-${uid}@example.com`, password: 'hashed', isVerified: true, qna: [] });
});

async function makeMatch(qna: Array<[string, string]> = [], userId = uid) {
  const job = await JobListing.create({
    title: 'Senior Engineer', company: 'Acme Corp', location: ['Remote'], tags: ['remote'], source: 'linkedin',
    description: 'Build things.', url: `https://acme.example.com/jobs/${new mongoose.Types.ObjectId()}`,
    salary: { min: 1, max: 2, currency: 'USD' }, postedDate: new Date('2026-08-01'),
  });
  return MatchRecord.create({
    userId, jobId: job._id, matchScore: 80, verdict: 'Good', reasoning: 'r',
    qna: qna.map(([question, answer], i) => ({ question, answer, createdAt: new Date(Date.now() - 100000 + i) })),
  });
}
const post = (body: any) => request(app).post('/api/users/create-answer').send(body);
const snapshot = async (id: any) =>
  (await MatchRecord.findById(id).lean())!.qna!.map((e: any) => [e.question, e.answer, +e.createdAt]);
const sysPrompt = (n = 0): string => mockCreate.mock.calls[n][0].messages[0].content;

function expectBlocked(res: request.Response) {
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ success: false, code: 'UNSEEN_CONTENT' });
  expect(['link', 'attachment', 'media']).toContain(res.body.kind);
  expect(typeof res.body.reference).toBe('string');
  expect(res.body.message).toEqual(expect.any(String));
  expect(res.body.message).not.toMatch(/[–—]/);
  expect(res.body.answer).toBeUndefined();
}

describe('preflight guard', () => {
  it('append: owner case blocked, no OpenAI call, qna unchanged', async () => {
    const m = await makeMatch([[NORMAL_Q, 'a1']]);
    const before = await snapshot(m._id);
    const res = await post({ question: OWNER_Q, jobResultId: String(m._id) });
    expectBlocked(res);
    expect(res.body.kind).toBe('link');
    expect(res.body.reference).toContain('xyz.com/some-slug');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(await snapshot(m._id)).toEqual(before);
  });

  it('regenerate: prior answer untouched', async () => {
    const m = await makeMatch([[OWNER_Q, 'old fabricated answer']]);
    const before = await snapshot(m._id);
    expectBlocked(await post({ question: OWNER_Q, jobResultId: String(m._id), regenerate: true }));
    expect(mockCreate).not.toHaveBeenCalled();
    expect(await snapshot(m._id)).toEqual(before);
  });

  it('without jobResultId: still blocked', async () => {
    expectBlocked(await post({ question: OWNER_Q }));
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each<[string, any]>([
    ['style instructions only', { customInstructions: 'keep it casual' }],
    ['URL in style instructions', { customInstructions: 'I read https://xyz.com/some-slug' }],
    ['whitespace notes', { unseenContentNotes: '  \n\t ' }],
    ['empty notes', { unseenContentNotes: '' }],
    ['number notes', { unseenContentNotes: 42 }],
    ['array notes', { unseenContentNotes: ['I read it'] }],
    ['object notes', { unseenContentNotes: { a: 1 } }],
    ['boolean notes', { unseenContentNotes: true }],
    ['null notes', { unseenContentNotes: null }],
  ])('%s does not bypass the guard', async (_n, extra) => {
    const m = await makeMatch();
    expectBlocked(await post({ question: OWNER_Q, jobResultId: String(m._id), ...extra }));
    expect(mockCreate).not.toHaveBeenCalled();
    expect(await snapshot(m._id)).toEqual([]);
  });

  it('ownership check precedes the guard', async () => {
    const m = await makeMatch([], new mongoose.Types.ObjectId());
    const res = await post({ question: OWNER_Q, jobResultId: String(m._id) });
    expect(res.status).toBe(403);
    expect(res.body.code).toBeUndefined();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('notes allow generation: one call, heading + notes in system prompt, persisted', async () => {
    const m = await makeMatch();
    const res = await post({ question: OWNER_Q, jobResultId: String(m._id), unseenContentNotes: '  The page argues for small teams.  ' });
    expect(res.body).toMatchObject({ success: true, answer: 'Generated answer text' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(sysPrompt()).toContain(HEADING);
    expect(sysPrompt()).toContain('The page argues for small teams.');
    expect((await snapshot(m._id)).map((e) => e.slice(0, 2))).toEqual([[OWNER_Q, 'Generated answer text']]);
  });

  it('notes + regenerate replaces the prior entry', async () => {
    const m = await makeMatch([[OWNER_Q, 'old']]);
    await post({ question: OWNER_Q, jobResultId: String(m._id), regenerate: true, unseenContentNotes: 'my take' });
    expect((await snapshot(m._id)).map((e) => e.slice(0, 2))).toEqual([[OWNER_Q, 'Generated answer text']]);
  });

  it('notes without jobResultId generate', async () => {
    const res = await post({ question: OWNER_Q, unseenContentNotes: 'my take' });
    expect(res.body.success).toBe(true);
    expect(sysPrompt()).toContain('my take');
  });

  it('notes cut to exactly 1000 chars after trimming', async () => {
    await post({ question: OWNER_Q, unseenContentNotes: '     ' + 'Z'.repeat(1200) });
    expect(sysPrompt()).toContain('Z'.repeat(1000));
    expect(sysPrompt()).not.toContain('Z'.repeat(1001));
  });

  it('customInstructions still cut to 500 alongside notes', async () => {
    await post({ question: OWNER_Q, unseenContentNotes: 'my take', customInstructions: 'Q'.repeat(600) });
    expect(sysPrompt()).toContain('Q'.repeat(500));
    expect(sysPrompt()).not.toContain('Q'.repeat(501));
  });

  it('heading present iff notes non-empty', () => {
    expect(getAnswerComposerInstructions([], {})).not.toContain(HEADING);
    expect(getAnswerComposerInstructions([], {}, null, undefined, 'casual', '')).not.toContain(HEADING);
    expect(getAnswerComposerInstructions([], {}, null, undefined, undefined, 'N1')).toContain(HEADING);
    expect(getAnswerComposerInstructions([], {})).toContain('UNSEEN_CONTENT');
  });
});

describe('sentinel path', () => {
  const variants = ['UNSEEN_CONTENT', '"UNSEEN_CONTENT."', '**UNSEEN_CONTENT**', '`UNSEEN_CONTENT`!', '  UNSEEN_CONTENT\n'];
  const expectSentinel = (res: request.Response) => {
    expectBlocked(res);
    expect(res.body.kind).toBe('link');
    expect(res.body.reference).toBe('the content it mentions');
  };

  it.each(variants)('append: %j persists nothing', async (v) => {
    mockCreate.mockResolvedValue(reply(v));
    const m = await makeMatch();
    expectSentinel(await post({ question: NORMAL_Q, jobResultId: String(m._id) }));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(await snapshot(m._id)).toEqual([]);
  });

  it.each(variants)('regenerate: %j leaves prior answer', async (v) => {
    mockCreate.mockResolvedValue(reply(v));
    const m = await makeMatch([[NORMAL_Q, 'prior']]);
    const before = await snapshot(m._id);
    expectSentinel(await post({ question: NORMAL_Q, jobResultId: String(m._id), regenerate: true }));
    expect(await snapshot(m._id)).toEqual(before);
  });

  it('without jobResultId', async () => {
    mockCreate.mockResolvedValue(reply('UNSEEN_CONTENT'));
    expectSentinel(await post({ question: NORMAL_Q }));
  });

  it('sentinel despite notes persists nothing', async () => {
    mockCreate.mockResolvedValue(reply('UNSEEN_CONTENT'));
    const m = await makeMatch();
    const res = await post({ question: OWNER_Q, jobResultId: String(m._id), unseenContentNotes: 'x' });
    expect(res.body).toMatchObject({ success: false, code: 'UNSEEN_CONTENT' });
    expect(await snapshot(m._id)).toEqual([]);
  });

  it('prose containing the token is a normal answer', async () => {
    const prose = 'I once shipped an UNSEEN_CONTENT status code in a moderation service.';
    mockCreate.mockResolvedValue(reply(prose));
    const m = await makeMatch();
    const res = await post({ question: NORMAL_Q, jobResultId: String(m._id) });
    expect(res.body).toMatchObject({ success: true, answer: prose });
    expect((await snapshot(m._id))[0][1]).toBe(prose);
  });
});

describe('normal questions unchanged', () => {
  it('append', async () => {
    const m = await makeMatch([['Why us?', 'because']]);
    const res = await post({ question: NORMAL_Q, jobResultId: String(m._id) });
    expect(res.body).toEqual({ success: true, answer: 'Generated answer text' });
    expect((await snapshot(m._id)).map((e) => e.slice(0, 2))).toEqual([['Why us?', 'because'], [NORMAL_Q, 'Generated answer text']]);
    expect(sysPrompt()).not.toContain(HEADING);
  });
  it('regenerate', async () => {
    const m = await makeMatch([[NORMAL_Q, 'old']]);
    await post({ question: NORMAL_Q, jobResultId: String(m._id), regenerate: true });
    expect((await snapshot(m._id)).map((e) => e.slice(0, 2))).toEqual([[NORMAL_Q, 'Generated answer text']]);
  });
});

describe('re-injection filter', () => {
  const seed: Array<[string, string]> = [
    [OWNER_Q, 'FABRICATED_LINK_ANSWER'],
    ['Why do you want to join Acme?', 'GENUINE_ANSWER_ONE'],
    ['Watch the video above and tell us your takeaways', 'FABRICATED_VIDEO_ANSWER'],
    [NORMAL_Q, 'GENUINE_ANSWER_TWO'],
    ['Review the attached PDF and comment on it', 'FABRICATED_PDF_ANSWER'],
  ];
  const check = (all: string) => {
    expect(all).toContain('GENUINE_ANSWER_ONE');
    expect(all).toContain('GENUINE_ANSWER_TWO');
    expect(all).not.toContain('FABRICATED_');
    expect(all).not.toContain('xyz.com/some-slug');
  };

  it('answer prompt excludes flagged history; DB not rewritten', async () => {
    const m = await makeMatch(seed);
    await post({ question: 'Describe your greatest strength.', jobResultId: String(m._id) });
    check(JSON.stringify(mockCreate.mock.calls[0][0].messages));
    expect((await snapshot(m._id)).slice(0, 5).map((e) => e.slice(0, 2))).toEqual(seed);
  });

  it('job chat context excludes flagged entries', async () => {
    const m = await makeMatch(seed);
    const up = await request(app).post('/api/chat/conversations').send({ contextType: 'job', contextMatchId: String(m._id) });
    const res = await request(app).post('/api/chat').send({ message: 'Help me prep', conversationId: up.body.conversationId });
    expect(res.status).toBe(200);
    check(JSON.stringify(mockCreate.mock.calls[0][0].messages));
  });

  it('job chat: unflagged entries survive even when many newer flagged entries exist', async () => {
    const flagged: Array<[string, string]> = Array.from({ length: 25 }, (_, i) => [`Please read https://a.io/${i}`, `FABRICATED_${i}`]);
    const m = await makeMatch([['Why Acme?', 'GENUINE_OLD'], ...flagged]);
    const up = await request(app).post('/api/chat/conversations').send({ contextType: 'job', contextMatchId: String(m._id) });
    await request(app).post('/api/chat').send({ message: 'Help me prep', conversationId: up.body.conversationId });
    const all = JSON.stringify(mockCreate.mock.calls[0][0].messages);
    expect(all).not.toContain('FABRICATED_');
    expect(all).toContain('GENUINE_OLD');
  });

  it('answer prompt: unflagged entries survive even when many newer flagged entries exist', async () => {
    const flagged: Array<[string, string]> = Array.from({ length: 25 }, (_, i) => [`Please read https://a.io/${i}`, `FABRICATED_${i}`]);
    const m = await makeMatch([['Why Acme?', 'GENUINE_OLD'], ...flagged]);
    await post({ question: NORMAL_Q, jobResultId: String(m._id) });
    const all = JSON.stringify(mockCreate.mock.calls[0][0].messages);
    expect(all).not.toContain('FABRICATED_');
    expect(all).toContain('GENUINE_OLD');
  });
});
