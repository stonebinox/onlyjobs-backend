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
import http from 'http';
import request from 'supertest';
import express from 'express';
import User from '../models/User';
import userRoutes from '../routes/userRoutes';
import { answerQuestion, getUserQnAForClient } from '../services/userService';

const mockCreate = (OpenAI as unknown as jest.Mock)().chat.completions
  .create as jest.Mock;

let userId: string;

const app = express();
app.use(express.json());
app.use((req: any, _res: any, next: any) => {
  req.user = { id: userId };
  next();
});
app.use('/api/users', userRoutes);

const makeUser = (extra: object = {}) =>
  User.create({
    email: `u${Date.now()}${Math.random()}@example.com`,
    name: 'Test',
    password: 'x',
    ...extra,
  });

const reply = (content: string) =>
  mockCreate.mockResolvedValue({ choices: [{ message: { content } }] });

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

beforeEach(() => mockCreate.mockReset());

describe('5frt smoke', () => {
  it('writes the submitted id and falls back to the raw answer on bad model output', async () => {
    const user = await makeUser({
      qna: [{ questionId: 'your-story', answer: '', skipped: true }],
    });
    reply('not json');
    await answerQuestion(user, {
      questionId: 'your-story',
      answer: 'my raw answer',
      mode: 'text',
    });
    const after = await User.findById(user._id).lean();
    expect(after!.qna).toHaveLength(1);
    expect(after!.qna[0]).toMatchObject({
      questionId: 'your-story',
      answer: 'my raw answer',
      skipped: false,
    });
    expect(after!.qnaVersion).toBe(1);
  });

  it('serializes stale rows for the client', async () => {
    const user = await makeUser({
      qna: [
        { questionId: 'your-story', answer: 'a', mode: 'text' },
        { questionId: 'gone-question', answer: 'b', mode: 'text' },
      ],
    });
    const rows = await getUserQnAForClient(user);
    expect(rows[0]).toMatchObject({
      id: 'your-story',
      questionId: 'your-story',
      skipped: false,
      stale: false,
    });
    expect(rows[1]).toMatchObject({ question: 'Earlier question', stale: true });
  });

  it('rate limits shared Q&A routes after 150 requests per user', async () => {
    const user = await makeUser();
    userId = user._id.toString();
    reply('{"questionId":"your-story","question":"q"}');
    let last = 0;
    for (let i = 0; i < 150; i++) {
      last = (await request(server).get('/api/users/question')).status;
    }
    expect(last).toBe(200);
    const blocked = await request(server).post('/api/users/answer').send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toMatch(/take a break/);
    const skip = await request(server)
      .post('/api/users/skip-question')
      .send({ questionId: 'your-story' });
    expect(skip.status).toBe(200);
  });
});
