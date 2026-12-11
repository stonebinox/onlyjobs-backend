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
import { answerQuestion, skipQuestion, resetUserQna } from '../services/userService';

const app = express();
app.use(express.json());
app.use('/api/users', userRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(res.statusCode !== 200 ? res.statusCode : 500).json({ error: err.message });
});

const Q = questions.map((q) => q.id);
const reply = (content: string) => ({ choices: [{ message: { content } }] });
const mk = async (qna: any[] = []) =>
  User.create({ email: `u${new mongoose.Types.ObjectId()}@example.com`, password: 'hashed_x', qna });
const setNull = (u: any) => User.collection.updateOne({ _id: u._id }, { $set: { qnaVersion: null } });
const raw = async (u: any) => (await User.collection.findOne({ _id: u._id }))! as any;
// Like the real SDK, consume the uploaded stream before answering (the controller
// unlinks the temp file as soon as transcription returns).
const transcribes = (result: string | Error) => async ({ file }: { file: AsyncIterable<unknown> }) => {
  for await (const _chunk of file) { /* drain */ }
  if (result instanceof Error) throw result;
  return result;
};
const postAudio = (u: any, questionId: string) =>
  request(server)
    .post('/api/users/answer-audio')
    .set('x-test-user', String(u._id))
    .field('questionId', questionId)
    .attach('file', Buffer.from('fake-audio-bytes'), { filename: 'a.webm', contentType: 'audio/webm' });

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
});

describe('qnaVersion explicitly null', () => {
  it('answer works and writes version 1', async () => {
    const u = await mk();
    await setNull(u);
    expect((await raw(u)).qnaVersion).toBeNull();
    const fresh = (await User.findById(u._id))!;
    await expect(answerQuestion(fresh, { questionId: Q[0], answer: 'hello', mode: 'text' })).resolves.toBe(true);
    const d = await raw(u);
    expect(d.qnaVersion).toBe(1);
    expect(d.qna.map((r: any) => r.questionId)).toEqual([Q[0]]);
  });

  it('skip works and writes version 1', async () => {
    const u = await mk();
    await setNull(u);
    const fresh = (await User.findById(u._id))!;
    await expect(skipQuestion(fresh, Q[1])).resolves.toBe(true);
    const d = await raw(u);
    expect(d.qnaVersion).toBe(1);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0]).toMatchObject({ questionId: Q[1], skipped: true });
  });

  it('reset works, clears qna and writes version 1', async () => {
    const u = await mk([{ questionId: Q[0], answer: 'a', mode: 'text' }]);
    await setNull(u);
    await resetUserQna(u._id);
    const d = await raw(u);
    expect(d.qna).toEqual([]);
    expect(d.qnaVersion).toBe(1);
  });

  it('reset works when qnaVersion is missing entirely', async () => {
    const u = await mk([{ questionId: Q[0], answer: 'a', mode: 'text' }]);
    await User.collection.updateOne({ _id: u._id }, { $unset: { qnaVersion: '' } });
    await resetUserQna(u._id);
    const d = await raw(u);
    expect(d.qna).toEqual([]);
    expect(d.qnaVersion).toBe(1);
  });

  it('versions keep incrementing across answer -> skip -> reset after starting from null', async () => {
    const u = await mk();
    await setNull(u);
    await answerQuestion((await User.findById(u._id))!, { questionId: Q[0], answer: 'x', mode: 'text' });
    await skipQuestion((await User.findById(u._id))!, Q[1]);
    expect((await raw(u)).qnaVersion).toBe(2);
    await resetUserQna(u._id);
    const d = await raw(u);
    expect(d.qnaVersion).toBe(3);
    expect(d.qna).toEqual([]);
  });

  it('reset still increments a normal numeric version', async () => {
    const u = await mk();
    await User.collection.updateOne({ _id: u._id }, { $set: { qnaVersion: 7 } });
    await resetUserQna(u._id);
    expect((await raw(u)).qnaVersion).toBe(8);
  });
});

describe('POST /api/users/answer-audio success path', () => {
  it('persists a voice row with the raw transcript when rephrase returns nothing usable, and returns 200', async () => {
    const u = await mk();
    mockTranscribe.mockImplementation(transcribes('I want to build great products'));
    const res = await postAudio(u, Q[0]);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockTranscribe).toHaveBeenCalledTimes(1);
    const d = await raw(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0]).toMatchObject({
      questionId: Q[0],
      answer: 'I want to build great products',
      mode: 'voice',
    });
    expect(!!d.qna[0].skipped).toBe(false);
  });

  it('stores the rephrased transcript when the model returns one for the submitted question', async () => {
    const u = await mk();
    mockTranscribe.mockImplementation(transcribes('um i like building stuff'));
    mockCreate.mockResolvedValue(
      reply(JSON.stringify([{ questionId: Q[0], rephrasedAnswer: 'I enjoy building products.' }]))
    );
    const res = await postAudio(u, Q[0]);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const d = await raw(u);
    expect(d.qna).toHaveLength(1);
    expect(d.qna[0]).toMatchObject({
      questionId: Q[0],
      answer: 'I enjoy building products.',
      mode: 'voice',
    });
  });

  it('transcription failure persists nothing and does not return success', async () => {
    const u = await mk();
    mockTranscribe.mockImplementation(transcribes(new Error('whisper down')));
    const res = await postAudio(u, Q[0]);
    expect(res.status).toBe(500);
    expect((await raw(u)).qna ?? []).toHaveLength(0);
  });
});
