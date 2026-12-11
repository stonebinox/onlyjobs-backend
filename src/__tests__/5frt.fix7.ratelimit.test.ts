import http from 'http';
import request from 'supertest';
import express from 'express';
import { qnaLimiter } from '../middleware/qnaRateLimit';

const MSG =
  "You've answered a lot of questions in the last hour. Please take a break and try again later.";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const app = express();
app.use((req: any, _res: any, next: any) => {
  req.user = { id: req.header('x-user') };
  next();
});
app.get('/q', qnaLimiter, (_req, res) => {
  res.json({ ok: true });
});

let server: http.Server;
let now = 0;
let seq = 0;
const newUser = () => `u-${++seq}-${Math.random()}`;
const hit = (user: string) => request(server).get('/q').set('x-user', user);
const burst = async (user: string, n: number) => {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await hit(user)).status);
  return statuses;
};

beforeAll((done) => {
  server = http.createServer(app).listen(0, done);
});
afterAll((done) => {
  server.close(done);
});
beforeEach(() => {
  now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('qnaLimiter sliding window', () => {
  it('(a) allows 150, rejects the 151st with message and Retry-After', async () => {
    const u = newUser();
    const s = await burst(u, 150);
    expect(s.every((x) => x === 200)).toBe(true);
    const res = await hit(u);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ message: MSG });
    expect(res.headers['retry-after']).toBe(String(HOUR / 1000));
  });

  it('(b) rolling boundary: stays blocked until the oldest request leaves the window', async () => {
    const u = newUser();
    await burst(u, 100); // t0
    now += 30 * MIN;
    await burst(u, 50); // t0+30m
    now += 29 * MIN + 59 * 1000; // t0 + 59m59s
    expect((await hit(u)).status).toBe(429);

    now += 2 * 1000; // t0 + 60m01s: the 100 at t0 expired, the 50 have not
    const s = await burst(u, 101);
    expect(s.slice(0, 100).every((x) => x === 200)).toBe(true);
    expect(s[100]).toBe(429);
  });

  it('(b2) Retry-After reflects time until the oldest request expires', async () => {
    const u = newUser();
    await burst(u, 1);
    now += 10 * MIN;
    await burst(u, 149);
    const res = await hit(u);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe(String(50 * 60));
  });

  it('(c) burst at end of one clock hour cannot be repeated right after the boundary', async () => {
    const u = newUser();
    now = Math.ceil(now / HOUR) * HOUR - 30 * 1000; // 30s before the hour
    expect((await burst(u, 150)).every((x) => x === 200)).toBe(true);
    now += 60 * 1000; // 30s after the hour boundary
    expect((await hit(u)).status).toBe(429);
    now += 30 * MIN;
    expect((await hit(u)).status).toBe(429);
  });

  it('(d) users are isolated', async () => {
    const a = newUser();
    const b = newUser();
    await burst(a, 150);
    expect((await hit(a)).status).toBe(429);
    expect((await hit(b)).status).toBe(200);
  });

  it('(e) rejected requests are not counted', async () => {
    const u = newUser();
    await burst(u, 1); // t0
    now += 1 * MIN;
    await burst(u, 149); // t0+1m
    // 20 rejected attempts must not extend the block
    const rejected = await burst(u, 20);
    expect(rejected.every((x) => x === 429)).toBe(true);
    now = 1_700_000_000_000 + HOUR + 1000; // only the t0 request expired
    const s = await burst(u, 3);
    expect(s).toEqual([200, 429, 429]);
    // once the t0+1m batch expires, the full allowance returns (rejected ones left no trace)
    now = 1_700_000_000_000 + HOUR + MIN + 1000;
    const s2 = await burst(u, 150);
    expect(s2.filter((x) => x === 200).length).toBe(149);
  });
});
