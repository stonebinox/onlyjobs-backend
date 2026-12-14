// onlyjobs-o18r: chat was down because tool-bearing completions carried reasoning_effort, and the raw
// OpenAI error reached the client. OpenAI is mocked; Mongo is the in-memory server.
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

import http from 'http';
import OpenAI from 'openai';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import User from '../models/User';
import { processMessage } from '../services/chatService';
import chatRoutes from '../routes/chatRoutes';
import { errorHandler } from '../middleware/errorHandler';
import { historyToolCallResponse, plainReply } from './chat.history.helpers';

const mockCreate = (OpenAI as any).__mockCreate as jest.Mock;

const PRODUCTION_MESSAGE =
  "Function tools with reasoning_effort are not supported for gpt-5.4-mini in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
const openAiError = (status: number) => Object.assign(new Error(PRODUCTION_MESSAGE), { status });

let userId: mongoose.Types.ObjectId;
let server: http.Server;
let savedModel: string | undefined;

const app = express();
app.use(express.json());
app.use((req: any, _res: any, next: any) => {
  req.user = { _id: userId };
  next();
});
app.use('/api/chat', chatRoutes);
app.use(errorHandler);

beforeAll((done) => {
  server = http.createServer(app).listen(0, done);
});

afterAll((done) => {
  server.close(done);
});

beforeEach(async () => {
  savedModel = process.env.GPT_MODEL;
  process.env.GPT_MODEL = 'gpt-5.4-mini';
  mockCreate.mockReset();
  userId = new mongoose.Types.ObjectId();
  await User.create({ _id: userId, email: `o18r-${userId}@example.com`, password: 'hashed', name: 'Smoke User' });
});

afterEach(() => {
  if (savedModel === undefined) delete process.env.GPT_MODEL;
  else process.env.GPT_MODEL = savedModel;
  jest.restoreAllMocks();
});

it('gets a reply from an API that rejects tools combined with reasoning_effort', async () => {
  mockCreate.mockImplementation(async (body: any) => {
    if (body.tools && 'reasoning_effort' in body) throw openAiError(400);
    const lookedUp = body.messages.some((m: any) => m.role === 'tool');
    return lookedUp ? plainReply('SMOKE REPLY') : historyToolCallResponse;
  });

  const result = await processMessage(userId.toString(), 'hello');

  expect(result.reply).toBe('SMOKE REPLY');
  expect(mockCreate).toHaveBeenCalledTimes(2);
});

it.each([400, 401, 404, 429])('an OpenAI %s becomes a generic 500 and is logged in full', async (status) => {
  const error = openAiError(status);
  mockCreate.mockRejectedValue(error);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  const res = await request(server).post('/api/chat').send({ message: 'hello' });

  expect(res.status).toBe(500);
  expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' });
  expect(JSON.stringify(res.body)).not.toContain('reasoning_effort');
  expect(log).toHaveBeenCalledWith('[Chat] sendMessage failed:', error);
});

it('a 404 with an unknown message is answered "Not found" and logged in full', async () => {
  const secret = 'ENOENT /srv/secrets/openai.key sk-live-SECRET123';
  const error = Object.assign(new Error(secret), { statusCode: 404 });
  mockCreate.mockRejectedValue(error);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  const res = await request(server).post('/api/chat').send({ message: 'hello' });

  expect(res.status).toBe(404);
  expect(res.body).toEqual({ error: 'Not found' });
  expect(JSON.stringify(res.body)).not.toContain(secret);
  expect(log).toHaveBeenCalledWith('[Chat] sendMessage failed:', error);
});

it.each(['Conversation not found', 'Match not found', 'Job conversation has no contextMatchId'])(
  'the app 404 "%s" reaches the client unchanged',
  async (message) => {
    mockCreate.mockRejectedValue(Object.assign(new Error(message), { statusCode: 404 }));

    const res = await request(server).post('/api/chat').send({ message: 'hello' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: message });
  }
);
