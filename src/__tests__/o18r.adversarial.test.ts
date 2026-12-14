/**
 * onlyjobs-o18r: independent adversarial tests, written from the requirement and
 * the public contract only (chatService / chatController were not read).
 *
 * DB lifecycle (mongodb-memory-server, per-test cleanup) comes from ./setup.ts.
 */
import http from 'http';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';

const mockCreate = jest.fn();

jest.mock('openai', () => {
  const actual = jest.requireActual('openai');
  const Ctor: any = jest.fn().mockImplementation(() => ({
    chat: { completions: { create: (...args: any[]) => mockCreate(...args) } },
  }));
  Object.assign(Ctor, {
    APIError: actual.APIError,
    APIConnectionError: actual.APIConnectionError,
    APIConnectionTimeoutError: actual.APIConnectionTimeoutError,
    APIUserAbortError: actual.APIUserAbortError,
  });
  return { ...actual, __esModule: true, default: Ctor, OpenAI: Ctor };
});
// Keep a developer .env from overriding GPT_MODEL (especially the "unset" case).
jest.mock('dotenv', () => ({
  __esModule: true,
  default: { config: jest.fn() },
  config: jest.fn(),
}));

process.env.JWT_SECRET = 'o18r-secret';
process.env.OPENAI_API_KEY = 'sk-test-o18r';
delete process.env.GPT_MODEL;

import app from '../app';
import User from '../models/User';
import ChatConversation from '../models/ChatConversation';
import MatchRecord from '../models/MatchRecord';
import JobListing from '../models/JobListing';

const { APIError, APIConnectionError, APIConnectionTimeoutError } =
  jest.requireActual('openai');

const GENERIC = { error: 'Something went wrong. Please try again.' };
const RATE = { error: 'Rate limit exceeded. Maximum 50 messages per hour.' };
const PROD_MSG =
  "Function tools with reasoning_effort are not supported for gpt-5.4-mini in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
const FORCED = { type: 'function', function: { name: 'load_user_history' } };
const MODELS: (string | undefined)[] = [
  'gpt-5.4-mini',
  'gpt-5.4',
  'gpt-5-mini',
  'gpt-4o-mini',
  undefined,
];

// ---------------------------------------------------------------- fake OpenAI
let bodies: any[] = [];

const text = (content: string | null) => ({
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
});
let callSeq = 0;
const toolCall = (name = 'load_user_history', args = '{}') => ({
  choices: [
    {
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `call_${++callSeq}`, type: 'function', function: { name, arguments: args } },
        ],
      },
    },
  ],
});

const apiError = (status: number, message: string) =>
  APIError.generate(status, { error: { message, type: 'invalid_request_error' } }, undefined, new Headers());

const has = (o: any, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Strict fake: rejects what live OpenAI rejects, then delegates to `script`. */
function strict(script: (body: any, i: number) => any) {
  mockCreate.mockImplementation(async (body: any) => {
    // shallow copy keeps an explicit `reasoning_effort: undefined` key visible
    const snap = { ...body, messages: [...(body.messages ?? [])] };
    bodies.push(snap);
    if (body.tools && has(body, 'reasoning_effort') && body.reasoning_effort !== undefined) {
      throw apiError(400, PROD_MSG);
    }
    if (String(body.model).startsWith('gpt-4o') && body.reasoning_effort !== undefined) {
      throw apiError(400, 'Unrecognized request argument supplied: reasoning_effort');
    }
    return script(snap, bodies.length - 1);
  });
}

/** tool call on the first tools-carrying request, text afterwards */
const normalScript = () => {
  let toolCalls = 0;
  return (body: any) => (body.tools && toolCalls++ === 0 ? toolCall() : text('Here is your answer.'));
};

const toolBodies = () => bodies.filter((b) => has(b, 'tools'));

function assertToolBodiesClean() {
  expect(toolBodies().length).toBeGreaterThan(0);
  const offenders = toolBodies().map((b, i) => ({ i, b })).filter(({ b }) => has(b, 'reasoning_effort'));
  expect(offenders.map(({ i, b }) => ({ i, model: b.model, reasoning_effort: b.reasoning_effort }))).toEqual([]);
  for (const b of toolBodies()) {
    expect(Array.isArray(b.tools)).toBe(true);
    expect(b.tools.length).toBeGreaterThan(0);
  }
  // The forced first call must offer the function it forces.
  expect(toolBodies()[0].tools.map((t: any) => t.function?.name)).toContain('load_user_history');
}

// ------------------------------------------------- per-model service loading
const shared: Record<string, any> = {
  mongoose: require('mongoose'),
};
const MODEL_FILES = [
  'ChatConversation', 'ChatMemory', 'FieldProfile', 'JobListing', 'MatchRecord',
  'MatchRunLog', 'MetaEventOutbox', 'RejectionSignal', 'Transaction', 'User',
];
for (const m of MODEL_FILES) shared[m] = require(`../models/${m}`);

/** Fresh chatService with GPT_MODEL applied even if it is read at import time. */
function loadService(model: string | undefined): typeof import('../services/chatService') {
  if (model === undefined) delete process.env.GPT_MODEL;
  else process.env.GPT_MODEL = model;
  let svc: any;
  jest.isolateModules(() => {
    jest.doMock('mongoose', () => shared.mongoose);
    for (const m of MODEL_FILES) jest.doMock(`../models/${m}`, () => shared[m]);
    svc = require('../services/chatService');
  });
  return svc;
}

// ------------------------------------------------------------------ fixtures
let n = 0;
const mkUser = () =>
  User.create({ name: 'T', email: `o18r${++n}-${Date.now()}@example.com`, password: 'x'.repeat(20) });

async function mkMatch(userId: any) {
  const job = await JobListing.create({
    title: 'Engineer',
    company: 'Acme',
    location: ['Remote'],
    source: 'test',
    description: 'Build things',
    url: `https://example.com/j/${++n}`,
  });
  return MatchRecord.create({
    userId,
    jobId: job._id,
    matchScore: 80,
    verdict: 'good',
    reasoning: 'fits',
  });
}

const mkConvo = (userId: any, extra: any = {}) =>
  ChatConversation.create({ userId, title: 't', ...extra });

const userMsgs = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ role: 'user', content: `m${i}`, createdAt: new Date() }));

const settle = () => new Promise((r) => setTimeout(r, 150));

// -------------------------------------------------------------------- server
let server: http.Server;
beforeAll((done) => {
  server = http.createServer(app).listen(0, done);
});
afterAll((done) => {
  server.close(() => done());
});

const post = (user: any, body: any) =>
  request(server)
    .post('/api/chat')
    .set('Authorization', `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET!)}`)
    .send(body);

beforeEach(() => {
  bodies = [];
  callSeq = 0;
  mockCreate.mockReset();
  delete process.env.GPT_MODEL;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await settle(); // let any fire-and-forget work finish before collections are wiped
  jest.restoreAllMocks();
});

// ======================================================= request bodies
describe.each(MODELS.map((m) => [m ?? 'unset', m] as const))('GPT_MODEL=%s', (_label, model) => {
  const run = async (script: (b: any, i: number) => any, convoExtra?: (u: any) => Promise<any>) => {
    const svc = loadService(model);
    const user = await mkUser();
    const convo = convoExtra ? await mkConvo(user._id, await convoExtra(user)) : undefined;
    strict(script);
    const result = await svc.processMessage(String(user._id), 'What jobs did I match?', convo && String(convo._id));
    await settle();
    return { result, svc, user };
  };
  const expectModel = () => {
    if (model) for (const b of toolBodies()) expect(b.model).toBe(model);
  };

  it('normal turn: forced first call, clean follow-up, strict fake accepts it', async () => {
    const { result } = await run(normalScript());
    expect(result.reply).toBe('Here is your answer.');
    expect(result.conversationId).toBeTruthy();
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(bodies[0].tool_choice).toEqual(FORCED);
    expect(has(bodies[0], 'tools')).toBe(true);
    expect(has(bodies[1], 'tools')).toBe(true);
    expect(bodies[1].tool_choice).toBe('auto');
    assertToolBodiesClean();
    expectModel();
  });

  it('model keeps calling the tool: every iteration is clean and the loop ends', async () => {
    await run((b) => {
      if (bodies.length > 25) throw new Error('runaway loop');
      return b.tools && b.tool_choice !== 'none' ? toolCall() : text('done');
    }).catch((e) => {
      if (bodies.length > 25) throw e;
      // a capped loop may reject; the bodies are still checked below
    });
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(bodies.length).toBeLessThanOrEqual(25);
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
    expectModel();
  });

  it('model answers without calling the forced tool: every call is clean', async () => {
    await run(() => text('no tool for you')).catch(() => {});
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
    expectModel();
  });

  it('model calls an unknown tool / sends bad JSON args: every call is clean', async () => {
    await run((b, i) => (i === 0 ? toolCall('nope', '{not json') : text('ok'))).catch(() => {});
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
    expectModel();
  });

  it('model returns empty content after the tool: every call is clean', async () => {
    await run((b, i) => (i === 0 ? toolCall() : text(i === 1 ? '' : null))).catch(() => {});
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
    expectModel();
  });

  it('job chat turn: forced first call and clean bodies', async () => {
    const { result } = await run(normalScript(), async (u) => ({
      contextType: 'job',
      contextMatchId: (await mkMatch(u._id))._id,
    }));
    expect(result.reply).toBe('Here is your answer.');
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
    expectModel();
  });

  it('second turn of a conversation forces load_user_history again', async () => {
    const { result, svc, user } = await run(normalScript());
    bodies = [];
    strict(normalScript());
    await svc.processMessage(String(user._id), 'And another?', result.conversationId);
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
  });

  it('long conversation (summary path): tool calls clean; no call at all would be rejected live', async () => {
    const svc = loadService(model);
    const user = await mkUser();
    const old = new Date(Date.now() - 3 * 3600_000);
    const convo = await mkConvo(user._id, {
      messages: Array.from({ length: 60 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: `history ${i}`,
        createdAt: old,
      })),
    });
    strict(normalScript());
    await svc.processMessage(String(user._id), 'Recap please', String(convo._id));
    await settle();
    assertToolBodiesClean();
    expect(toolBodies()[0].tool_choice).toEqual(FORCED);
    if (model === 'gpt-4o-mini') {
      // beyond requirement 1: gpt-4o-mini rejects reasoning_effort with or without tools
      expect(bodies.filter((b) => b.reasoning_effort !== undefined).map((b) => b.messages[0]?.content?.slice(0, 80))).toEqual([]);
    }
  });
});

// ====================================================== HTTP: full turn
describe('POST /api/chat full turn against the strict fake', () => {
  it.each(['gpt-5.4-mini', undefined])('succeeds with GPT_MODEL=%s', async (model) => {
    if (model) process.env.GPT_MODEL = model;
    const user = await mkUser();
    strict(normalScript());
    const res = await post(user, { message: 'hello' });
    expect({ status: res.status, body: res.body }).toEqual({
      status: 200,
      body: { reply: 'Here is your answer.', conversationId: expect.any(String) },
    });
    expect(bodies[0].tool_choice).toEqual(FORCED);
    assertToolBodiesClean();
  });
});

// ====================================================== HTTP: error mapping
describe('POST /api/chat error mapping', () => {
  const expectGeneric = (res: any) => {
    expect({ status: res.status, body: res.body }).toEqual({ status: 500, body: GENERIC });
  };

  const failures: [string, () => unknown][] = [
    ['provider 400 (production message)', () => apiError(400, PROD_MSG)],
    ['provider 400 unrecognized argument', () => apiError(400, 'Unrecognized request argument supplied: reasoning_effort')],
    ['provider 401 with key text', () => apiError(401, 'Incorrect API key provided: sk-proj-abc123.')],
    ['provider 403', () => apiError(403, 'Project does not have access to model')],
    ['provider 404 model not found (.status, not .statusCode)', () => apiError(404, 'The model `gpt-9` does not exist')],
    ['provider 429 rate limit', () => apiError(429, 'Rate limit exceeded for requests. Please try again in 20s.')],
    ['provider 500', () => apiError(500, 'The server had an error')],
    ['provider 503', () => apiError(503, 'Overloaded')],
    ['provider message mimicking app 404', () => apiError(400, 'Conversation not found')],
    ['provider message mimicking app match 404', () => apiError(400, 'Match not found')],
    ['connection error', () => new APIConnectionError({ message: 'connect ECONNREFUSED 10.0.0.1:443' })],
    ['timeout', () => new APIConnectionTimeoutError()],
    ['plain Error', () => new Error('secret internal detail')],
    ['error with statusCode 400', () => Object.assign(new Error('raw 400 detail'), { statusCode: 400 })],
    ['error with statusCode 429', () => Object.assign(new Error('raw 429 detail'), { statusCode: 429 })],
    ['thrown string', () => 'raw string failure'],
  ];

  describe.each([
    ['first call', 0],
    ['follow-up call after the tool', 1],
  ] as const)('failing on the %s', (_where, failAt) => {
    it.each(failures)('%s -> generic 500', async (_name, make) => {
      const user = await mkUser();
      mockCreate.mockImplementation(async () => {
        const i = bodies.push({}) - 1;
        if (i >= failAt) throw make();
        return toolCall();
      });
      const res = await post(user, { message: 'hello' });
      expect(bodies.length).toBeGreaterThan(failAt);
      expectGeneric(res);
    });
  });

  it('NODE_ENV=production: same generic body', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const user = await mkUser();
      mockCreate.mockRejectedValue(apiError(400, PROD_MSG));
      expectGeneric(await post(user, { message: 'hello' }));
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('malformed provider response (no choices) -> generic 500', async () => {
    const user = await mkUser();
    mockCreate.mockResolvedValue({ choices: [] });
    expectGeneric(await post(user, { message: 'hello' }));
  });

  it('database error with raw text -> generic 500', async () => {
    const user = await mkUser();
    strict(normalScript());
    const boom = () => {
      throw new Error('MongoServerError: E11000 secret-cluster.internal');
    };
    jest.spyOn(ChatConversation.prototype, 'save').mockImplementation(boom as any);
    jest.spyOn(ChatConversation, 'create').mockImplementation(boom as any);
    jest.spyOn(ChatConversation, 'findOneAndUpdate').mockImplementation(boom as any);
    jest.spyOn(ChatConversation, 'updateOne').mockImplementation(boom as any);
    expectGeneric(await post(user, { message: 'hello' }));
  });

  it('malformed conversationId: no raw cast text (generic 500 or app 404)', async () => {
    const user = await mkUser();
    strict(normalScript());
    const res = await post(user, { message: 'hello', conversationId: 'not-an-id' });
    expect([
      { status: 500, body: GENERIC },
      { status: 404, body: { error: 'Conversation not found' } },
    ]).toContainEqual({ status: res.status, body: res.body });
  });

  it('unknown conversationId -> 404 Conversation not found', async () => {
    const user = await mkUser();
    strict(normalScript());
    const res = await post(user, { message: 'hello', conversationId: String(new mongoose.Types.ObjectId()) });
    expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: { error: 'Conversation not found' } });
  });

  it("another user's conversation -> 404 Conversation not found", async () => {
    const [a, b] = [await mkUser(), await mkUser()];
    const convo = await mkConvo(b._id);
    strict(normalScript());
    const res = await post(a, { message: 'hello', conversationId: String(convo._id) });
    expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: { error: 'Conversation not found' } });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each(["another user's match", 'a deleted match'])('job chat with %s -> 404 Match not found', async (kind) => {
    const [a, b] = [await mkUser(), await mkUser()];
    const matchId = kind === 'a deleted match' ? new mongoose.Types.ObjectId() : (await mkMatch(b._id))._id;
    const convo = await mkConvo(a._id, { contextType: 'job', contextMatchId: matchId });
    strict(normalScript());
    const res = await post(a, { message: 'hello', conversationId: String(convo._id) });
    expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: { error: 'Match not found' } });
  });

  it('50 user messages in the last hour -> app 429, provider not called', async () => {
    const user = await mkUser();
    await mkConvo(user._id, { messages: userMsgs(50) });
    strict(normalScript());
    const res = await post(user, { message: 'hello' });
    expect({ status: res.status, body: res.body }).toEqual({ status: 429, body: RATE });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('49 user messages in the last hour -> still allowed', async () => {
    const user = await mkUser();
    await mkConvo(user._id, { messages: userMsgs(49) });
    strict(normalScript());
    expect((await post(user, { message: 'hello' })).status).toBe(200);
  });

  it.each([
    ['missing', {}],
    ['empty', { message: '' }],
    ['whitespace', { message: '   ' }],
    ['number', { message: 42 }],
    ['null', { message: null }],
  ])('%s message -> 400', async (_name, body) => {
    const user = await mkUser();
    strict(normalScript());
    const res = await post(user, body);
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
