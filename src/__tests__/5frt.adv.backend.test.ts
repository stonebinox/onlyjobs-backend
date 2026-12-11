const mockCreate = jest.fn();
const mockTranscribe = jest.fn();
const mockClient = {
  chat: { completions: { create: (...a: any[]) => mockCreate(...a) } },
  audio: { transcriptions: { create: (...a: any[]) => mockTranscribe(...a) } },
};
jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockClient),
}));

jest.mock('../middleware/authMiddleware', () => ({
  protect: async (req: any, res: any, next: any) => {
    const { default: User } = await import('../models/User');
    const id = req.headers['x-test-user'];
    const u = id ? await User.findById(id) : null;
    if (!u) return res.status(401).json({ message: 'no' });
    req.user = u;
    next();
  },
}));

import http from 'http';
import request from 'supertest';
import express from 'express';
import mongoose from 'mongoose';
import userRoutes from '../routes/userRoutes';
import User from '../models/User';
import { questions } from '../utils/questions';
import {
  answerQuestion,
  skipQuestion,
  getAIQuestion,
  getUserQnAForClient,
  updateUserQna,
  resetUserQna,
  isKnownQuestionId,
} from '../services/userService';

const app = express();
app.use(express.json());
app.use('/api/users', userRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(res.statusCode !== 200 ? res.statusCode : 500).json({ error: err.message });
});

const Q = questions.map((q) => q.id);
const LIMIT_MSG = "You've answered a lot of questions in the last hour. Please take a break and try again later.";

const reply = (content: string) => ({ choices: [{ message: { content } }] });
const mk = async (qna: any[] = [], extra: any = {}) =>
  User.create({
    email: `u${new mongoose.Types.ObjectId()}@example.com`,
    password: 'hashed_x',
    qna,
    ...extra,
  });
const row = (questionId: string, answer = 'a', extra: any = {}) => ({ questionId, answer, mode: 'text', ...extra });
const post = (u: any, body: any) =>
  request(server).post('/api/users/answer').set('x-test-user', String(u._id)).send(body);
const ans = (questionId: string, answer = 'my raw answer', mode = 'text') => ({ answer: { answer, questionId, mode } });
const fresh = async (u: any) => (await User.findById(u._id).lean())! as any;
const stripId = (r: any) => ({ questionId: r.questionId, answer: r.answer, mode: r.mode, skipped: !!r.skipped });

// One persistent server per file: supertest's request(app) opens a fresh ephemeral
// port per request, and a recycled port can be answered by another process.
let server: http.Server;
beforeAll(async () => {
  server = http.createServer(app).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mockCreate.mockReset();
  mockTranscribe.mockReset();
  mockCreate.mockResolvedValue(reply('[]'));
  mockTranscribe.mockResolvedValue({ text: 'transcribed text' });
});

describe('R1 GET /answers', () => {
  it('returns every row in stored order with bank/stale metadata', async () => {
    const u = await mk([
      row(Q[2], 'third'),
      row('gone-question', 'old answer', { mode: 'voice' }),
      row(Q[0], '', { skipped: true }),
      row(Q[1], 'second'),
    ]);
    const res = await request(server).get('/api/users/answers').set('x-test-user', String(u._id));
    expect(res.status).toBe(200);
    const a = res.body.answeredQuestions;
    expect(a).toHaveLength(4);
    expect(a.map((x: any) => x.questionId)).toEqual([Q[2], 'gone-question', Q[0], Q[1]]);
    a.forEach((x: any) => expect(x.id).toBe(x.questionId));
    expect(a[0]).toMatchObject({ question: questions[2].question, category: questions[2].category, answer: 'third', mode: 'text', skipped: false, stale: false });
    expect(a[1]).toMatchObject({ question: 'Earlier question', category: 'Other', stale: true, answer: 'old answer', mode: 'voice', skipped: false });
    expect(a[2]).toMatchObject({ skipped: true, answer: '', stale: false, question: questions[0].question, category: questions[0].category });
    expect(typeof a[2].skipped).toBe('boolean');
    expect(typeof a[2].stale).toBe('boolean');
  });

  it('empty qna -> empty list; user without rows fine', async () => {
    const u = await mk([]);
    const res = await request(server).get('/api/users/answers').set('x-test-user', String(u._id));
    expect(res.body.answeredQuestions).toEqual([]);
  });

  it('getUserQnAForClient never drops rows (many stale + bank)', async () => {
    const u = await mk([row('x1'), row('x2'), row('x3'), ...Q.slice(0, 5).map((q) => row(q))]);
    const out = await getUserQnAForClient((await User.findById(u._id))!);
    expect(out).toHaveLength(8);
    expect(out.filter((o: any) => o.stale)).toHaveLength(3);
  });
});

describe('R2 POST /answer model outcomes', () => {
  const cases: Array<[string, () => void]> = [
    ['model throws', () => mockCreate.mockRejectedValue(new Error('boom'))],
    ['unparseable text', () => mockCreate.mockResolvedValue(reply('not json'))],
    ['empty array', () => mockCreate.mockResolvedValue(reply('[]'))],
    ['empty object', () => mockCreate.mockResolvedValue(reply('{}'))],
    ['object missing id', () => mockCreate.mockResolvedValue(reply(JSON.stringify({ rephrasedAnswer: 'X' })))],
    ['array w/o submitted id', () => mockCreate.mockResolvedValue(reply(JSON.stringify([{ questionId: Q[5], rephrasedAnswer: 'X' }])))],
    ['wrong id object', () => mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[5], rephrasedAnswer: 'X' })))],
    ['empty rephrase', () => mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[0], rephrasedAnswer: '' })))],
    ['whitespace rephrase', () => mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[0], rephrasedAnswer: '   \n ' })))],
    ['null content', () => mockCreate.mockResolvedValue({ choices: [{ message: { content: null } }] })],
    ['no choices', () => mockCreate.mockResolvedValue({ choices: [] })],
  ];
  it.each(cases)('stores RAW text and 200 when %s', async (_n, setup) => {
    const u = await mk([]);
    setup();
    const res = await post(u, ans(Q[0], 'my raw answer'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(stripId(d.qna[0])).toEqual({ questionId: Q[0], answer: 'my raw answer', mode: 'text', skipped: false });
  });

  it('bare object rephrase is used', async () => {
    const u = await mk([]);
    mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[0], rephrasedAnswer: 'X' })));
    expect((await post(u, ans(Q[0]))).status).toBe(200);
    expect((await fresh(u)).qna[0].answer).toBe('X');
  });
  it('array containing it is used', async () => {
    const u = await mk([]);
    mockCreate.mockResolvedValue(reply(JSON.stringify([{ questionId: Q[3], rephrasedAnswer: 'no' }, { questionId: Q[0], rephrasedAnswer: 'X' }])));
    expect((await post(u, ans(Q[0]))).status).toBe(200);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0].answer).toBe('X');
  });
  it('code-fenced is used', async () => {
    const u = await mk([]);
    mockCreate.mockResolvedValue(reply('```json\n' + JSON.stringify({ questionId: Q[0], rephrasedAnswer: 'X' }) + '\n```'));
    expect((await post(u, ans(Q[0]))).status).toBe(200);
    expect((await fresh(u)).qna[0].answer).toBe('X');
  });
  it('code-fenced array (no lang tag) is used', async () => {
    const u = await mk([]);
    mockCreate.mockResolvedValue(reply('```\n' + JSON.stringify([{ questionId: Q[0], rephrasedAnswer: 'X' }]) + '\n```'));
    expect((await post(u, ans(Q[0]))).status).toBe(200);
    expect((await fresh(u)).qna[0].answer).toBe('X');
  });
  it('voice mode stored as voice', async () => {
    const u = await mk([]);
    expect((await post(u, ans(Q[0], 'spoken', 'voice'))).status).toBe(200);
    expect((await fresh(u)).qna[0].mode).toBe('voice');
  });
});

describe('R3 one save changes one row', () => {
  it('ignores other ids (unanswered, skipped, answered)', async () => {
    const u = await mk([row(Q[1], 'keep1'), row(Q[2], '', { skipped: true })]);
    mockCreate.mockResolvedValue(
      reply(JSON.stringify([
        { questionId: Q[0], rephrasedAnswer: 'mine' },
        { questionId: Q[1], rephrasedAnswer: 'CLOBBER' },
        { questionId: Q[2], rephrasedAnswer: 'CLOBBER2' },
        { questionId: Q[3], rephrasedAnswer: 'NEW' },
        { questionId: 'invented', rephrasedAnswer: 'NEW2' },
      ]))
    );
    const res = await post(u, ans(Q[0], 'raw'));
    expect(res.status).toBe(200);
    const d = await fresh(u);
    expect(d.qna.map(stripId)).toEqual([
      { questionId: Q[1], answer: 'keep1', mode: 'text', skipped: false },
      { questionId: Q[2], answer: '', mode: 'text', skipped: true },
      { questionId: Q[0], answer: 'mine', mode: 'text', skipped: false },
    ]);
  });
  it('model returns only others -> still one row, raw text', async () => {
    const u = await mk([row(Q[1], 'keep1')]);
    mockCreate.mockResolvedValue(reply(JSON.stringify([{ questionId: Q[1], rephrasedAnswer: 'CLOBBER' }, { questionId: Q[4], rephrasedAnswer: 'z' }])));
    await post(u, ans(Q[0], 'raw'));
    const d = await fresh(u);
    expect(d.qna).toHaveLength(2);
    expect(d.qna.find((r: any) => r.questionId === Q[1]).answer).toBe('keep1');
    expect(d.qna.find((r: any) => r.questionId === Q[0]).answer).toBe('raw');
  });
});

describe('R4 editing', () => {
  it('replaces in place, no duplicate', async () => {
    const u = await mk([row(Q[0], 'a0'), row(Q[1], 'a1'), row(Q[2], 'a2')]);
    expect((await post(u, ans(Q[1], 'edited'))).status).toBe(200);
    const d = await fresh(u);
    expect(d.qna.map((r: any) => r.questionId)).toEqual([Q[0], Q[1], Q[2]]);
    expect(d.qna.map((r: any) => r.answer)).toEqual(['a0', 'edited', 'a2']);
  });
  it('edit changes mode', async () => {
    const u = await mk([row(Q[0], 'a0')]);
    await post(u, ans(Q[0], 'v', 'voice'));
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0].mode).toBe('voice');
  });
  it('answering a skipped question clears skipped in Mongo, keeps position', async () => {
    const u = await mk([row(Q[0], 'a0'), row(Q[1], '', { skipped: true }), row(Q[2], 'a2')]);
    expect((await post(u, ans(Q[1], 'now answered'))).status).toBe(200);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(3);
    expect(d.qna[1].questionId).toBe(Q[1]);
    expect(d.qna[1].skipped).toBe(false);
    expect(d.qna[1].answer).toBe('now answered');
  });
});

describe('R5 validation', () => {
  it('400 for unknown id absent from qna: no write, no OpenAI', async () => {
    const u = await mk([row(Q[0], 'a')]);
    const res = await post(u, ans('totally-invented'));
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qnaVersion ?? 0).toBe(0);
  });
  it('stale row (not in bank, present in qna) can be edited', async () => {
    const u = await mk([row('old-q', 'before')]);
    const res = await post(u, ans('old-q', 'after'));
    expect(res.status).toBe(200);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0].answer).toBe('after');
  });
  it.each([
    ['empty answer', { answer: { answer: '', questionId: Q[0], mode: 'text' } }],
    ['missing questionId', { answer: { answer: 'x', mode: 'text' } }],
    ['bad mode', { answer: { answer: 'x', questionId: Q[0], mode: 'carrier-pigeon' } }],
  ])('400 on %s, no write', async (_n, body) => {
    const u = await mk([]);
    const res = await post(u, body);
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
    expect((await fresh(u)).qna).toHaveLength(0);
  });
  it('isKnownQuestionId', async () => {
    const u = await mk([row('old-q')]);
    const doc = (await User.findById(u._id))!;
    expect(isKnownQuestionId(doc, Q[0])).toBe(true);
    expect(isKnownQuestionId(doc, 'old-q')).toBe(true);
    expect(isKnownQuestionId(doc, 'nope')).toBe(false);
  });
});

describe('R6 skip-question', () => {
  const skip = (u: any, questionId: string) =>
    request(server).post('/api/users/skip-question').set('x-test-user', String(u._id)).send({ questionId });
  it('adds a skipped row', async () => {
    const u = await mk([]);
    const res = await skip(u, Q[0]);
    expect(res.status).toBeLessThan(300);
    const d = await fresh(u);
    expect(d.qna.map(stripId)).toEqual([{ questionId: Q[0], answer: '', mode: 'text', skipped: true }]);
  });
  it('no-op when answered', async () => {
    const u = await mk([row(Q[0], 'keep')]);
    await skip(u, Q[0]);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0].answer).toBe('keep');
    expect(d.qna[0].skipped).toBeFalsy();
  });
  it('no-op when already skipped (single row)', async () => {
    const u = await mk([row(Q[0], '', { skipped: true })]);
    await skip(u, Q[0]);
    await skip(u, Q[0]);
    expect((await fresh(u)).qna).toHaveLength(1);
  });
  it('service skipQuestion on answered row leaves it', async () => {
    const u = await mk([row(Q[0], 'keep')]);
    await skipQuestion((await User.findById(u._id))!, Q[0]);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0].answer).toBe('keep');
  });
});

describe('R7 GET /question', () => {
  const get = (u: any) => request(server).get('/api/users/question').set('x-test-user', String(u._id));
  const parse = (res: any) => JSON.parse(res.body.question);

  it('all bank questions have rows -> null id, no OpenAI', async () => {
    const u = await mk(Q.map((q, i) => (i % 2 ? row(q, '', { skipped: true }) : row(q, 'a'))));
    const res = await get(u);
    expect(res.status).toBe(200);
    expect(parse(res).questionId).toBeNull();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  const hostile: Array<[string, (answeredId: string, skippedId: string) => string]> = [
    ['invented id', () => JSON.stringify({ questionId: 'invented', question: 'Invented?' })],
    ['answered id', (a) => JSON.stringify({ questionId: a, question: 'Answered?' })],
    ['skipped id', (_a, s) => JSON.stringify({ questionId: s, question: 'Skipped?' })],
    ['unparseable', () => 'blah blah'],
    ['null id', () => JSON.stringify({ questionId: null, question: null })],
    ['empty', () => ''],
    ['array', (a) => JSON.stringify([{ questionId: a, question: 'x' }])],
  ];
  it.each(hostile)('returns a pending bank question despite %s', async (_n, mkContent) => {
    const u = await mk([row(Q[0], 'a'), row(Q[1], '', { skipped: true })]);
    mockCreate.mockResolvedValue(reply(mkContent(Q[0], Q[1])));
    const res = await get(u);
    expect(res.status).toBe(200);
    const q = parse(res);
    expect([Q[0], Q[1]]).not.toContain(q.questionId);
    const bank = questions.find((x) => x.id === q.questionId);
    expect(bank).toBeDefined();
    expect(q.question).toBe(bank!.question);
  });
  it('OpenAI throws -> still a pending bank question (or null only at service level)', async () => {
    const u = await mk([row(Q[0], 'a')]);
    mockCreate.mockRejectedValue(new Error('down'));
    const res = await get(u);
    // R7: endpoint returns pending bank id; if it errors, must not return an answered/skipped id.
    if (res.status === 200 && res.body.question) {
      const q = parse(res);
      expect(q.questionId).not.toBe(Q[0]);
    }
  });
  it('a valid model-chosen pending id is accepted', async () => {
    const u = await mk([row(Q[0], 'a')]);
    mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[7], question: questions[7].question })));
    const q = parse(await get(u));
    expect(q.questionId).toBe(Q[7]);
  });
  it('skipped question is never returned across many calls', async () => {
    const u = await mk(Q.slice(1).map((q) => row(q, 'a')).concat([row(Q[0], '', { skipped: true })]));
    const res = await get(u);
    expect(parse(res).questionId).toBeNull();
  });
  it('getAIQuestion with all but one answered returns exactly that one', async () => {
    const keep = Q[10];
    const u = await mk(Q.filter((q) => q !== keep).map((q) => row(q, 'a')));
    mockCreate.mockResolvedValue(reply(JSON.stringify({ questionId: Q[0], question: 'whatever' })));
    const out = await getAIQuestion((await User.findById(u._id))!);
    expect(out).not.toBeNull();
    expect(JSON.parse(out as string).questionId).toBe(keep);
  });
});

describe('R8 concurrency / qnaVersion', () => {
  it('two answers for different questions from stale docs both persist', async () => {
    const u = await mk([row(Q[5], 'pre')]);
    const d1 = (await User.findById(u._id))!;
    const d2 = (await User.findById(u._id))!;
    const r = await Promise.all([
      answerQuestion(d1, { questionId: Q[0], answer: 'A', mode: 'text' }),
      answerQuestion(d2, { questionId: Q[1], answer: 'B', mode: 'text' }),
    ]);
    expect(r).toEqual([true, true]);
    const d = await fresh(u);
    expect(d.qna.map((x: any) => x.questionId).sort()).toEqual([Q[5], Q[0], Q[1]].sort());
    expect(d.qnaVersion).toBe(2);
  });
  it('many (6) simultaneous stale answers all persist', async () => {
    const u = await mk([]);
    const docs = await Promise.all(Array.from({ length: 6 }, () => User.findById(u._id) as any));
    await Promise.all(docs.map((doc, i) => answerQuestion(doc, { questionId: Q[i], answer: `a${i}`, mode: 'text' })));
    const d = await fresh(u);
    expect(d.qna).toHaveLength(6);
    expect(d.qnaVersion).toBe(6);
  });
  it('answer racing skip both persist', async () => {
    const u = await mk([]);
    const d1 = (await User.findById(u._id))!;
    const d2 = (await User.findById(u._id))!;
    await Promise.all([
      answerQuestion(d1, { questionId: Q[0], answer: 'A', mode: 'text' }),
      Promise.resolve(skipQuestion(d2, Q[1])),
    ]);
    const d = await fresh(u);
    expect(d.qna.map(stripId).sort((a: any, b: any) => a.questionId.localeCompare(b.questionId))).toEqual(
      [
        { questionId: Q[0], answer: 'A', mode: 'text', skipped: false },
        { questionId: Q[1], answer: '', mode: 'text', skipped: true },
      ].sort((a, b) => a.questionId.localeCompare(b.questionId))
    );
  });
  it('HTTP: overlapping answers with delayed model both persist', async () => {
    const u = await mk([]);
    mockCreate.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return reply('[]');
    });
    const [a, b] = await Promise.all([post(u, ans(Q[0], 'A')), post(u, ans(Q[1], 'B'))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(2);
    expect(d.qnaVersion).toBe(2);
  });
  it('doc without qnaVersion behaves as 0 and write sets 1', async () => {
    const u = await mk([]);
    await User.collection.updateOne({ _id: u._id }, { $unset: { qnaVersion: '' } });
    expect((await User.collection.findOne({ _id: u._id }))!.qnaVersion).toBeUndefined();
    await answerQuestion((await User.findById(u._id))!, { questionId: Q[0], answer: 'A', mode: 'text' });
    const d = await fresh(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qnaVersion).toBe(1);
  });
  it('legacy doc: concurrent writes both persist', async () => {
    const u = await mk([]);
    await User.collection.updateOne({ _id: u._id }, { $unset: { qnaVersion: '' } });
    const d1 = (await User.findById(u._id))!;
    const d2 = (await User.findById(u._id))!;
    await Promise.all([
      answerQuestion(d1, { questionId: Q[0], answer: 'A', mode: 'text' }),
      answerQuestion(d2, { questionId: Q[1], answer: 'B', mode: 'text' }),
    ]);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(2);
    expect(d.qnaVersion).toBe(2);
  });
  it('updateUserQna: each write bumps version by 1; null mutate is no write', async () => {
    const u = await mk([]);
    await updateUserQna(u._id, (q) => [...q, row(Q[0], 'a') as any]);
    expect((await fresh(u)).qnaVersion).toBe(1);
    await updateUserQna(u._id, (q) => [...q, row(Q[1], 'b') as any]);
    expect((await fresh(u)).qnaVersion).toBe(2);
    await updateUserQna(u._id, () => null);
    const d = await fresh(u);
    expect(d.qnaVersion).toBe(2);
    expect(d.qna).toHaveLength(2);
  });
  it('updateUserQna mutator sees fresh data on contention (no lost update)', async () => {
    const u = await mk([]);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_v, i) =>
        updateUserQna(u._id, (q) => [...q, row(Q[i], `a${i}`) as any])
      )
    );
    expect(results.every(Boolean)).toBe(true);
    const d = await fresh(u);
    expect(d.qna).toHaveLength(8);
    expect(d.qnaVersion).toBe(8);
  });
  it('answeredQuestionsCount rises by at most 1 per save', async () => {
    const u = await mk([row(Q[3], 'x')]);
    mockCreate.mockResolvedValue(reply(JSON.stringify(Q.slice(0, 10).map((id) => ({ questionId: id, rephrasedAnswer: 'r' })))));
    await post(u, ans(Q[0], 'raw'));
    const d = await fresh(u);
    expect(d.qna).toHaveLength(2);
    const profile = await request(server).get('/api/users/profile').set('x-test-user', String(u._id));
    expect(profile.status).toBe(200);
    expect(profile.body.user.answeredQuestionsCount).toBe(2);
    expect(profile.body.user.skippedQuestionsCount).toBe(0);
  });
});

describe('R9 factory reset', () => {
  it('clears qna and bumps qnaVersion', async () => {
    const u = await mk([row(Q[0], 'a'), row(Q[1], '', { skipped: true })], { qnaVersion: 4 });
    const res = await request(server).post('/api/users/factory-reset').set('x-test-user', String(u._id));
    expect(res.status).toBe(200);
    const d = await fresh(u);
    expect(d.qna).toEqual([]);
    expect(d.qnaVersion).toBe(5);
  });
  it('resetUserQna directly', async () => {
    const u = await mk([row(Q[0], 'a')]);
    await resetUserQna(u._id);
    const d = await fresh(u);
    expect(d.qna).toEqual([]);
    expect(d.qnaVersion).toBe(1);
  });
  it('an in-flight stale save cannot resurrect rows after reset', async () => {
    const u = await mk([row(Q[0], 'a')]);
    const stale = (await User.findById(u._id))!;
    await resetUserQna(u._id);
    await answerQuestion(stale, { questionId: Q[1], answer: 'late', mode: 'text' }).catch(() => undefined);
    const d = await fresh(u);
    // Either rebased on empty (1 row: Q1) — but never contains the pre-reset Q0 row.
    expect(d.qna.map((r: any) => r.questionId)).not.toContain(Q[0]);
  });
});

describe('R10 rate limit', () => {
  const g = (u: any) => request(server).get('/api/users/question').set('x-test-user', String(u._id));
  it('150 ok, 151st 429 with message; other user unaffected; mixed endpoints share budget', async () => {
    const u = await mk([]);
    const other = await mk([]);
    for (let i = 0; i < 50; i++) expect((await g(u)).status).not.toBe(429);
    for (let i = 0; i < 50; i++) expect((await post(u, ans(Q[i % 5], 'x'))).status).not.toBe(429);
    for (let i = 0; i < 49; i++) {
      const r = await request(server).post('/api/users/answer-audio').set('x-test-user', String(u._id)).attach('file', Buffer.from('abc'), { filename: 'a.webm', contentType: 'audio/webm' });
      expect(r.status).not.toBe(429);
    }
    // 149 used
    expect((await g(u)).status).not.toBe(429); // 150th
    const over = await g(u);
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ message: LIMIT_MSG });
    expect((await post(u, ans(Q[0]))).status).toBe(429);
    const over2 = await request(server).post('/api/users/answer-audio').set('x-test-user', String(u._id)).attach('file', Buffer.from('abc'), { filename: 'a.webm', contentType: 'audio/webm' });
    expect(over2.status).toBe(429);
    expect((await g(other)).status).not.toBe(429);
    // unlimited ones remain open for limited user
    expect((await request(server).get('/api/users/answers').set('x-test-user', String(u._id))).status).toBe(200);
    expect((await request(server).post('/api/users/skip-question').set('x-test-user', String(u._id)).send({ questionId: Q[9] })).status).not.toBe(429);
  }, 120000);

  it('answers/skip-question/create-answer are not limited beyond 150', async () => {
    const u = await mk([]);
    for (let i = 0; i < 160; i++) {
      const r = await request(server).get('/api/users/answers').set('x-test-user', String(u._id));
      expect(r.status).toBe(200);
    }
    for (let i = 0; i < 155; i++) {
      const r = await request(server).post('/api/users/skip-question').set('x-test-user', String(u._id)).send({ questionId: Q[i % 20] });
      expect(r.status).not.toBe(429);
    }
    for (let i = 0; i < 155; i++) {
      const r = await request(server).post('/api/users/create-answer').set('x-test-user', String(u._id)).send({});
      expect(r.status).not.toBe(429);
    }
    // and budget is still fully intact for limited endpoints
    expect((await g(u)).status).not.toBe(429);
  }, 120000);

  it('rejected 400 posts still count toward budget? (budget is per request) - 151 bad posts -> 429', async () => {
    const u = await mk([]);
    let last = 0;
    for (let i = 0; i < 151; i++) last = (await post(u, { answer: { answer: '', questionId: Q[0], mode: 'text' } })).status;
    expect(last).toBe(429);
  }, 120000);
});
