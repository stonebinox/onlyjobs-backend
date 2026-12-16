/**
 * onlyjobs-2lnp round 2 - independent adversarial tests: identity + concurrency.
 * Black box: real app + in-memory Mongo, only the Resend SDK is mocked. Every send can be
 * scripted per call (hold it open, then succeed or fail), so interleavings are forced
 * instead of hoped for. Tokens are taken from the HTML the mocked provider received.
 */
const mockSend = jest.fn();

jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));
jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockReturnValue({}),
}));
jest.mock("bcrypt", () => ({
  hash: (pw: string) => Promise.resolve(`hashed_${pw}`),
  compare: (pw: string, hash: string) => Promise.resolve(hash === `hashed_${pw}`),
}));

process.env.RESEND_API_KEY = "re_test_key";
process.env.JWT_SECRET = "test-jwt-secret";
process.env.FRONTEND_URL = "https://fe.test";
process.env.NODE_ENV = "test";
delete process.env.POSTHOG_KEY;

import request from "supertest";
import mongoose from "mongoose";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const expressApp = require("../app").default;
import http from "http";
const app: http.Server = http.createServer(expressApp);
import User from "../models/User";

jest.setTimeout(120000);

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

type Mail = { to: string; html: string; token: string; subject: string };
let delivered: Mail[] = [];
/** Everything handed to the provider, including sends that later failed. */
let attempted: Mail[] = [];

const parse = (args: any): Mail | null => {
  const html = String(args?.html ?? "");
  const m = html.match(/token=([A-Za-z0-9._~%-]+)/);
  if (!m) return null;
  const to = Array.isArray(args.to) ? args.to.join(",") : String(args.to);
  return { to, html, token: decodeURIComponent(m[1]), subject: String(args.subject ?? "") };
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Outcome = "ok" | "error" | "reject";
type Step = { wait?: Promise<unknown>; outcome: Outcome };
/** Behaviour for the next token-bearing sends, in call order. Unscripted sends succeed. */
let script: Step[] = [];

const installMock = () =>
  mockSend.mockImplementation(async (args: any) => {
    const mail = parse(args);
    if (!mail) return { data: { id: "em_other" }, error: null };
    attempted.push(mail);
    const step = script.shift() ?? { outcome: "ok" as const };
    if (step.wait) await step.wait;
    if (step.outcome === "reject") throw new Error("ECONNRESET");
    if (step.outcome === "error")
      return { data: null, error: { message: "provider down", statusCode: 500, name: "internal_server_error" } };
    delivered.push(mail);
    return { data: { id: "em_ok" }, error: null };
  });

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

let seq = 0;
let ipSeq = 0;
const nextIp = () => {
  ++ipSeq;
  return `198.19.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
};
const freshEmail = (p = "u") => `${p}${++seq}-${Date.now()}@example.test`;

const waitFor = async (pred: () => boolean, ms = 3000) => {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
};
const mailTo = (email: string) => delivered.filter((m) => m.to.includes(email));

async function signup() {
  const email = freshEmail();
  const res = await request(app)
    .post("/api/users/auth")
    .set("X-Forwarded-For", nextIp())
    .send({ email, password: "password123" });
  expect(res.status).toBe(200);
  if (!(await waitFor(() => mailTo(email).length > 0))) {
    throw new Error("signup never delivered an initial verification email");
  }
  await sleep(100);
  const first = mailTo(email)[0];
  const id = (await User.findOne({ email }).lean<any>())._id;
  delivered = [];
  attempted = [];
  return { email, id, jwt: res.body.token as string, first };
}

/** supertest requests are lazy; .then() fires them now. */
const fire = (t: request.Test) => Promise.resolve(t.then((r) => r));
const resend = (jwt: string) =>
  fire(request(app).post("/api/users/resend-verification").set("Authorization", `Bearer ${jwt}`).send({}));
const verify = (token: string) =>
  fire(request(app).post("/api/users/verify-email").set("X-Forwarded-For", nextIp()).send({ token }));
const changeReq = (jwt: string, newEmail: string) =>
  fire(
    request(app)
      .post("/api/users/email-change/request")
      .set("X-Forwarded-For", nextIp())
      .set("Authorization", `Bearer ${jwt}`)
      .send({ newEmail })
  );
const changeVerify = (token: string) =>
  fire(request(app).post("/api/users/email-change/verify").set("X-Forwarded-For", nextIp()).send({ token }));

const byId = (id: any) => User.findById(id).lean<any>();
const setExpiry = (id: any, deltaMs: number) =>
  User.collection.updateOne({ _id: id }, { $set: { emailVerificationExpires: new Date(Date.now() + deltaMs) } });
const expire = (id: any) => setExpiry(id, -5000);

/**
 * Click each token against the SAME final DB state (verification is single use, so the
 * document is restored between clicks). Returns the clicks that did not verify.
 */
async function deadLinks(id: any, tokens: string[]) {
  const snapshot = await byId(id);
  const dead: { token: string; status: number; message: string }[] = [];
  for (const token of [...new Set(tokens)]) {
    await User.collection.replaceOne({ _id: id }, snapshot);
    const r = await verify(token);
    const after = await byId(id);
    if (r.status !== 200 || after.isVerified !== true) dead.push({ token, status: r.status, message: r.body.message });
  }
  await User.collection.replaceOne({ _id: id }, snapshot);
  return dead;
}

/** Wait until p settles or ms passes (an implementation may legitimately serialize requests). */
const settledOrAfter = (p: Promise<unknown>, ms: number) => Promise.race([p.catch(() => undefined), sleep(ms)]);

/** Samples the stored token continuously until stopped. */
function watchTokens(id: any) {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => {
    while (on) {
      const d = await byId(id);
      if (d?.emailVerificationToken) seen.add(d.emailVerificationToken);
      await sleep(2);
    }
  })();
  return {
    stop: async () => {
      on = false;
      await loop;
      return seen;
    },
  };
}

beforeAll(async () => {
  for (const m of ["log", "error", "warn", "info"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  await waitFor(() => mongoose.connection.readyState === 1, 15000);
  await User.init();
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
});

afterAll((done) => {
  app.close(() => done());
});

beforeEach(() => {
  delivered = [];
  attempted = [];
  script = [];
  mockSend.mockReset();
  installMock();
});

const FAIL_MODES: Outcome[] = ["error", "reject"];

describe.each(FAIL_MODES)("1 identity after failed rotate (%s)", (mode) => {
  it.each(["expired", "absent"])("%s token: next resend re-sends the token the failed attempt stored; it verifies", async (kind) => {
    const u = await signup();
    if (kind === "expired") await expire(u.id);
    else
      await User.collection.updateOne({ _id: u.id }, { $unset: { emailVerificationToken: "", emailVerificationExpires: "" } });
    script = [{ outcome: mode }];
    expect((await resend(u.jwt)).status).toBe(500);
    expect(attempted).toHaveLength(1);
    const stored = (await byId(u.id)).emailVerificationToken;
    expect(stored).toBeTruthy();
    expect(stored).not.toBe(u.first.token);
    expect(attempted[0].token).toBe(stored);
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered.map((m) => m.token)).toEqual([stored]);
    expect((await verify(stored)).status).toBe(200);
    expect((await byId(u.id)).isVerified).toBe(true);
  });

  it("repeated failures keep the same token (no second new token before the first success)", async () => {
    const u = await signup();
    await expire(u.id);
    script = [{ outcome: mode }, { outcome: mode }, { outcome: mode }];
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(500);
    expect((await resend(u.jwt)).status).toBe(200);
    expect(attempted).toHaveLength(4);
    expect(new Set(attempted.map((m) => m.token)).size).toBe(1);
    expect(attempted[0].token).not.toBe(u.first.token);
    expect((await verify(delivered[0].token)).status).toBe(200);
  });

  it("failed signup send: the next resend re-sends the token signup stored", async () => {
    script = [{ outcome: mode }];
    const email = freshEmail();
    const res = await request(app).post("/api/users/auth").set("X-Forwarded-For", nextIp()).send({ email, password: "password123" });
    expect(res.status).toBe(200);
    expect(await waitFor(() => attempted.length === 1)).toBe(true);
    await sleep(250);
    const stored = (await User.findOne({ email }).lean<any>()).emailVerificationToken;
    expect(stored).toBeTruthy();
    expect((await resend(res.body.token)).status).toBe(200);
    expect(delivered.map((m) => m.token)).toEqual([stored]);
    expect((await verify(stored)).status).toBe(200);
  });
});

describe("2 identity on reuse", () => {
  it("two resends both send the signup token; it verifies", async () => {
    const u = await signup();
    expect((await resend(u.jwt)).status).toBe(200);
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered.map((m) => m.token)).toEqual([u.first.token, u.first.token]);
    expect((await verify(u.first.token)).status).toBe(200);
  });
});

describe("3 overlap reuse", () => {
  it("B starts while A's send (200ms) is in flight: both emails carry the signup token; it verifies", async () => {
    const u = await signup();
    script = [{ wait: sleep(200), outcome: "ok" }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const b = resend(u.jwt);
    const rs = await Promise.all([a, b]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(delivered.map((m) => m.token)).toEqual([u.first.token, u.first.token]);
    expect(await deadLinks(u.id, delivered.map((m) => m.token))).toEqual([]);
  });

  it("fired in the same tick, first send delayed 200ms", async () => {
    const u = await signup();
    script = [{ wait: sleep(200), outcome: "ok" }];
    const rs = await Promise.all([resend(u.jwt), resend(u.jwt)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(delivered.map((m) => m.token)).toEqual([u.first.token, u.first.token]);
    expect(await deadLinks(u.id, delivered.map((m) => m.token))).toEqual([]);
  });
});

describe("4 overlap rotate", () => {
  async function assertSingleToken(u: Awaited<ReturnType<typeof signup>>, statuses: number[], seen: Set<string>) {
    expect(statuses.filter((s) => s !== 200 && s !== 409)).toEqual([]);
    expect(statuses).toContain(200);
    // one email per 200, none for a 409
    expect(delivered).toHaveLength(statuses.filter((s) => s === 200).length);
    const tokens = [...new Set(delivered.map((m) => m.token))];
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).not.toBe(u.first.token);
    const newEver = new Set([...seen, ...attempted.map((m) => m.token)]);
    newEver.delete(u.first.token);
    expect([...newEver]).toEqual(tokens);
    expect(await deadLinks(u.id, tokens)).toEqual([]);
  }

  it("B starts while A's send (200ms) is in flight", async () => {
    const u = await signup();
    await expire(u.id);
    const w = watchTokens(u.id);
    script = [{ wait: sleep(200), outcome: "ok" }];
    let statuses: number[] = [];
    let seen = new Set<string>();
    try {
      const a = resend(u.jwt);
      expect(await waitFor(() => attempted.length >= 1)).toBe(true);
      const b = resend(u.jwt);
      statuses = (await Promise.all([a, b])).map((r) => r.status);
    } finally {
      seen = await w.stop();
    }
    await assertSingleToken(u, statuses, seen);
  });

  it("fired in the same tick, 25 fresh users (read-before-write race)", async () => {
    const bad: string[] = [];
    for (let i = 0; i < 25; i++) {
      const u = await signup();
      await expire(u.id);
      const w = watchTokens(u.id);
      script = [{ wait: sleep(100), outcome: "ok" }];
      const rs = await Promise.all([resend(u.jwt), resend(u.jwt)]);
      const seen = await w.stop();
      try {
        await assertSingleToken(u, rs.map((r) => r.status), seen);
      } catch (e) {
        bad.push(`iter ${i} statuses=${rs.map((r) => r.status)} ${String((e as Error).message).slice(0, 700)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe.each(FAIL_MODES)("5 rollback assassin (A fails: %s)", (mode) => {
  it("B completes its send first, then A's send fails: B's token verifies", async () => {
    const u = await signup();
    await expire(u.id);
    const gA = gate();
    script = [{ wait: gA.p, outcome: mode }, { outcome: "ok" }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const b = resend(u.jwt);
    await settledOrAfter(b, 1500);
    gA.open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([500, 200]);
    expect(delivered).toHaveLength(1);
    expect(await deadLinks(u.id, [delivered[0].token])).toEqual([]);
  });

  it("A's send fails while B's send is still in flight, then B's completes: B's token verifies", async () => {
    const u = await signup();
    await expire(u.id);
    const gA = gate();
    const gB = gate();
    script = [{ wait: gA.p, outcome: mode }, { wait: gB.p, outcome: "ok" }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const b = resend(u.jwt);
    await waitFor(() => attempted.length >= 2, 1500);
    gA.open();
    await settledOrAfter(a, 1500);
    gB.open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([500, 200]);
    expect(delivered).toHaveLength(1);
    expect(await deadLinks(u.id, [delivered[0].token])).toEqual([]);
  });

  it("live variant: A fails after B succeeded; B's 24h extension is not rolled back", async () => {
    const u = await signup();
    await setExpiry(u.id, 2 * MIN);
    const gA = gate();
    script = [{ wait: gA.p, outcome: mode }, { outcome: "ok" }];
    const started = Date.now();
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const b = resend(u.jwt);
    await settledOrAfter(b, 1500);
    gA.open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([500, 200]);
    expect(delivered.map((m) => m.token)).toEqual([u.first.token]);
    const exp = new Date((await byId(u.id)).emailVerificationExpires).getTime();
    expect(exp).toBeGreaterThan(started + 24 * HOUR - MIN);
    expect(await deadLinks(u.id, [u.first.token])).toEqual([]);
  });
});

describe("6 stale save: verify while a resend's send is in flight", () => {
  it.each(["ok", "error", "reject"] as Outcome[])("in-flight send then finishes with %s: user stays verified, token not restored", async (outcome) => {
    const u = await signup();
    const g = gate();
    script = [{ wait: g.p, outcome }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    expect(attempted[0].token).toBe(u.first.token);
    const v = verify(u.first.token);
    await settledOrAfter(v, 1500);
    g.open();
    const [ra, rv] = await Promise.all([a, v]);
    expect(rv.status).toBe(200);
    if (outcome === "ok") expect([200, 400, 409]).toContain(ra.status);
    else expect(ra.status).toBe(500);
    const final = await byId(u.id);
    expect(final.isVerified).toBe(true);
    expect(final.emailVerificationToken ?? null).toBeNull();
    expect(final.emailVerificationExpires ?? null).toBeNull();
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await byId(u.id)).isVerified).toBe(true);
  });

  it.each(FAIL_MODES)("rotate path: the in-flight token is used to verify, then the send reports %s: nothing is restored", async (outcome) => {
    // A provider can accept and deliver a message and still time out on the response.
    const u = await signup();
    await expire(u.id);
    const g = gate();
    script = [{ wait: g.p, outcome }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const token = attempted[0].token;
    const v = verify(token);
    await settledOrAfter(v, 1500);
    g.open();
    const [ra, rv] = await Promise.all([a, v]);
    expect(rv.status).toBe(200);
    expect(ra.status).toBe(500);
    const final = await byId(u.id);
    expect(final.isVerified).toBe(true);
    expect(final.emailVerificationToken ?? null).toBeNull();
    expect((await verify(token)).status).toBe(400);
  });
});

describe("7 expiry boundary", () => {
  it("A starts ~50ms before expiry with a 200ms send, B starts after expiry: every delivered token verifies", async () => {
    let valid = 0;
    const bad: any[] = [];
    for (let trial = 0; trial < 20 && valid < 6; trial++) {
      const u = await signup();
      script = [{ wait: sleep(200), outcome: "ok" }];
      await setExpiry(u.id, 50);
      const t0 = Date.now();
      const a = resend(u.jwt);
      expect(await waitFor(() => attempted.length >= 1)).toBe(true);
      const aToken = attempted[0].token;
      await sleep(Math.max(0, t0 + 110 - Date.now()));
      const b = resend(u.jwt);
      const rs = await Promise.all([a, b]);
      script = [];
      // premise: A observed the token while it was still live
      if (aToken !== u.first.token) continue;
      valid++;
      const statuses = rs.map((r) => r.status);
      const dead = await deadLinks(u.id, delivered.map((m) => m.token));
      if (delivered.length === 0 || dead.length || statuses.some((s) => s !== 200 && s !== 409)) {
        bad.push({ trial, statuses, signupToken: u.first.token, delivered: delivered.map((m) => m.token), dead });
      }
    }
    expect(valid).toBeGreaterThanOrEqual(3);
    expect(bad).toEqual([]);
  });
});

describe("8 email change overlapping a resend", () => {
  /** No token mailed (or attempted) to the CURRENT address may complete an email change. */
  async function assertCurrentInboxCannotChangeEmail(u: { id: any; email: string }) {
    const tokens = [...new Set(delivered.filter((m) => m.to === u.email).map((m) => m.token))];
    const snapshot = await byId(u.id);
    const hijacks: any[] = [];
    for (const token of tokens) {
      await User.collection.replaceOne({ _id: u.id }, snapshot);
      const r = await changeVerify(token);
      const after = await byId(u.id);
      if (after.email !== u.email) hijacks.push({ token, status: r.status, from: u.email, to: after.email });
    }
    await User.collection.replaceOne({ _id: u.id }, snapshot);
    expect(hijacks).toEqual([]);
  }

  it("resend's send is held open, email-change/request lands, then the resend's send succeeds", async () => {
    const u = await signup();
    await expire(u.id);
    const g = gate();
    script = [{ wait: g.p, outcome: "ok" }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const target = freshEmail("new");
    const c = changeReq(u.jwt, target);
    await settledOrAfter(c, 1500);
    g.open();
    await Promise.all([a, c]);
    expect(mailTo(u.email).length).toBeGreaterThan(0);
    await assertCurrentInboxCannotChangeEmail(u);
  });

  it.each(FAIL_MODES)("resend's send is held open, email-change/request succeeds, then the resend's send fails (%s): the change link still works", async (mode) => {
    const u = await signup();
    await expire(u.id);
    const g = gate();
    script = [{ wait: g.p, outcome: mode }, { outcome: "ok" }];
    const a = resend(u.jwt);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const target = freshEmail("new");
    const c = changeReq(u.jwt, target);
    await settledOrAfter(c, 1500);
    g.open();
    const [ra, rc] = await Promise.all([a, c]);
    expect(ra.status).toBe(500);
    expect(rc.status).toBe(200);
    expect((await changeVerify(mailTo(target)[0].token)).status).toBe(200);
    expect((await byId(u.id)).email).toBe(target);
  });

  it("email-change's send is held open, resend starts and completes, then the change send succeeds", async () => {
    const u = await signup();
    await expire(u.id);
    const g = gate();
    script = [{ wait: g.p, outcome: "ok" }];
    const target = freshEmail("new");
    const c = changeReq(u.jwt, target);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    expect(attempted[0].to).toBe(target);
    const a = resend(u.jwt);
    await settledOrAfter(a, 1500);
    g.open();
    await Promise.all([a, c]);
    await assertCurrentInboxCannotChangeEmail(u);
  });

  it.each(FAIL_MODES)("email-change's send is held open, resend starts and completes, then the change send fails (%s): resent link still verifies", async (mode) => {
    const u = await signup();
    await expire(u.id);
    const g = gate();
    script = [{ wait: g.p, outcome: mode }, { outcome: "ok" }];
    const c = changeReq(u.jwt, freshEmail("new"));
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const a = resend(u.jwt);
    await settledOrAfter(a, 1500);
    g.open();
    const [ra, rc] = await Promise.all([a, c]);
    expect(rc.status).toBe(500);
    await assertCurrentInboxCannotChangeEmail(u);
    if (ra.status === 200) {
      expect(await deadLinks(u.id, mailTo(u.email).map((m) => m.token))).toEqual([]);
    } else {
      expect(ra.status).toBe(409);
      expect(mailTo(u.email)).toEqual([]);
    }
  });

  it("fired in the same tick, 30 fresh users, alternating order", async () => {
    const bad: string[] = [];
    for (let i = 0; i < 30; i++) {
      const u = await signup();
      await expire(u.id);
      script = [{ wait: sleep(80), outcome: "ok" }, { wait: sleep(i % 3 ? 10 : 120), outcome: "ok" }];
      const target = freshEmail("new");
      const ps = i % 2 ? [changeReq(u.jwt, target), resend(u.jwt)] : [resend(u.jwt), changeReq(u.jwt, target)];
      await Promise.all(ps);
      script = [];
      try {
        await assertCurrentInboxCannotChangeEmail(u);
      } catch (e) {
        bad.push(`iter ${i}: ${String((e as Error).message).slice(0, 700)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe.each(FAIL_MODES)("9 limiter counts only successes (%s)", (mode) => {
  it("three failures then a success is allowed; 4th success is 429 with a message and no email", async () => {
    const u = await signup();
    script = [{ outcome: mode }, { outcome: mode }, { outcome: mode }];
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(500);
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(200);
    const calls = attempted.length;
    const r = await resend(u.jwt);
    expect(r.status).toBe(429);
    expect(typeof r.body.message).toBe("string");
    expect(r.body.message.trim().length).toBeGreaterThan(0);
    expect(attempted).toHaveLength(calls);
  });

  it("interleaved failures do not consume budget (F S F S F S -> S is 429)", async () => {
    const u = await signup();
    for (let i = 0; i < 3; i++) {
      script = [{ outcome: mode }];
      expect((await resend(u.jwt)).status).toBe(500);
      expect((await resend(u.jwt)).status).toBe(200);
    }
    expect((await resend(u.jwt)).status).toBe(429);
  });

  it("ten consecutive failures never produce a 429", async () => {
    const u = await signup();
    script = Array.from({ length: 10 }, () => ({ outcome: mode }));
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await resend(u.jwt)).status);
    expect(statuses).toEqual(Array(10).fill(500));
    expect((await resend(u.jwt)).status).toBe(200);
  });
});

describe.each(FAIL_MODES)("R3 no previously working link stops working (%s)", (mode) => {
  it("live initial link survives a failed resend", async () => {
    const u = await signup();
    script = [{ outcome: mode }];
    expect((await resend(u.jwt)).status).toBe(500);
    expect((await verify(u.first.token)).status).toBe(200);
  });

  // Named exception to R3: a SUPERSEDING action replaces outstanding links regardless of its
  // own send outcome. Each case asserts the supersession AND recovery from the failure.
  it("exception (b): failed resend while a change is pending cancels the change; a later resend delivers a working link", async () => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    attempted = [];
    script = [{ outcome: mode }];
    expect((await resend(u.jwt)).status).toBe(500);
    expect(attempted.map((m) => m.to)).toEqual([u.email]);
    expect(attempted[0].token).not.toBe(link.token);
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await byId(u.id)).email).toBe(u.email);
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered.map((m) => m.to)).toEqual([u.email]);
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await verify(delivered[0].token)).status).toBe(200);
    expect((await byId(u.id)).isVerified).toBe(true);
    expect((await byId(u.id)).email).toBe(u.email);
  });

  it("exception (a): failed email-change request supersedes the initial link; retrying the change delivers a working link", async () => {
    const u = await signup();
    const target = freshEmail("new");
    script = [{ outcome: mode }];
    expect((await changeReq(u.jwt, target)).status).toBe(500);
    expect(attempted.map((m) => m.to)).toEqual([target]);
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await byId(u.id)).isVerified).toBe(false);
    delivered = [];
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    expect(delivered.map((m) => m.to)).toEqual([target]);
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await changeVerify(delivered[0].token)).status).toBe(200);
    expect((await byId(u.id)).email).toBe(target);
  });

  it("exception (a): after a failed email-change request, a resend delivers a working initial link and the old one stays dead", async () => {
    const u = await signup();
    script = [{ outcome: mode }];
    expect((await changeReq(u.jwt, freshEmail("new"))).status).toBe(500);
    expect((await verify(u.first.token)).status).toBe(400);
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered.map((m) => m.to)).toEqual([u.email]);
    expect(delivered[0].token).not.toBe(u.first.token);
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await byId(u.id)).isVerified).toBe(false);
    expect((await verify(delivered[0].token)).status).toBe(200);
  });

  it.each(["same address", "different address"])("exception (a): failed second email-change request (%s on failure) supersedes the earlier change link; retry delivers a working link", async (kind) => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    const second = kind === "same address" ? target : freshEmail("other");
    attempted = [];
    script = [{ outcome: mode }];
    expect((await changeReq(u.jwt, second)).status).toBe(500);
    expect(attempted.map((m) => m.to)).toEqual([second]);
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await byId(u.id)).email).toBe(u.email);
    delivered = [];
    expect((await changeReq(u.jwt, second)).status).toBe(200);
    expect(delivered.map((m) => m.to)).toEqual([second]);
    expect(delivered[0].token).not.toBe(link.token);
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await changeVerify(delivered[0].token)).status).toBe(200);
    expect((await byId(u.id)).email).toBe(second);
  });
});

describe("email-change contract", () => {
  it.each(FAIL_MODES)("failed send (%s) is 500; retrying the same address succeeds and its link works", async (mode) => {
    const u = await signup();
    const target = freshEmail("new");
    script = [{ outcome: mode }];
    expect((await changeReq(u.jwt, target)).status).toBe(500);
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    expect((await changeVerify(mailTo(target)[0].token)).status).toBe(200);
    expect((await byId(u.id)).email).toBe(target);
  });

  it("another user's pending address is 409 and sends nothing", async () => {
    const a = await signup();
    const b = await signup();
    const target = freshEmail("contested");
    expect((await changeReq(a.jwt, target)).status).toBe(200);
    const calls = attempted.length;
    expect((await changeReq(b.jwt, target)).status).toBe(409);
    expect(attempted).toHaveLength(calls);
  });

  it("requesting an email change supersedes every outstanding initial-verification link", async () => {
    const u = await signup();
    expect((await resend(u.jwt)).status).toBe(200);
    const resent = mailTo(u.email)[0].token;
    expect((await changeReq(u.jwt, freshEmail("new"))).status).toBe(200);
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await verify(resent)).status).toBe(400);
    expect((await byId(u.id)).isVerified).toBe(false);
  });
});

describe("10 initial verify concurrent with an email-change request", () => {
  type Kind = "verify-write" | "claim-write";

  /**
   * Pauses the first User write of the given kind just before it reaches the database
   * (query or document save), without caring how the implementation reads or locks.
   *  - verify-write: a write that sets isVerified to true
   *  - claim-write: a write that sets pendingEmail to `target`
   */
  function holdFirst(kind: Kind, target: string) {
    const g = gate();
    let hit = false;
    const matches = (get: (k: string) => unknown) =>
      kind === "verify-write" ? get("isVerified") === true : get("pendingEmail") === target;
    const pause = async () => {
      if (hit) return;
      hit = true;
      await g.p;
    };
    const Q = mongoose.Query.prototype as any;
    const realExec = Q.exec;
    const qs = jest.spyOn(Q, "exec").mockImplementation(async function (this: any, ...args: any[]) {
      const up = this.model === User ? this.getUpdate?.() : null;
      if (up && !Array.isArray(up) && matches((k) => (up.$set && k in up.$set ? up.$set[k] : up[k]))) await pause();
      return realExec.apply(this, args);
    });
    const M = mongoose.Model.prototype as any;
    const realSave = M.save;
    const ss = jest.spyOn(M, "save").mockImplementation(async function (this: any, ...args: any[]) {
      if (this.constructor === User && matches((k) => (this.isModified(k) ? this.get(k) : undefined))) await pause();
      return realSave.apply(this, args);
    });
    return {
      reached: () => hit,
      release: () => g.open(),
      restore: () => {
        g.open();
        qs.mockRestore();
        ss.mockRestore();
      },
    };
  }

  /**
   * Allowed final states:
   *  - change 2xx: its link was delivered and completes the change. verify either won (200, user
   *    verified) or was superseded by the change (400, user unverified - exception (a)).
   *  - change non-2xx: nothing was sent (or attempted) to the new address and verify won.
   * In both, verify's HTTP answer must agree with the stored isVerified.
   */
  async function assertConsistent(u: { id: any; email: string }, target: string, rv: any, rc: any) {
    const mid = await byId(u.id);
    const summary = `verify=${rv.status} change=${rc.status} isVerified=${mid.isVerified} pending=${mid.pendingEmail ?? null}`;
    expect([summary, [200, 400, 409].includes(rv.status)]).toEqual([summary, true]);
    expect([summary, mid.isVerified]).toEqual([summary, rv.status === 200]);
    const toTarget = attempted.filter((m) => m.to === target);
    if (rc.status >= 200 && rc.status < 300) {
      expect([summary, toTarget.length]).toEqual([summary, 1]);
      const r = await changeVerify(toTarget[0].token);
      expect([summary, r.status, r.body.message]).toEqual([summary, 200, r.body.message]);
      expect([summary, (await byId(u.id)).email]).toEqual([summary, target]);
    } else {
      expect([summary, rc.status < 500]).toEqual([summary, true]);
      expect([summary, toTarget.length]).toEqual([summary, 0]);
      expect([summary, rv.status]).toEqual([summary, 200]);
    }
  }

  it("verify is paused just before it marks the user verified; the change request runs; verify resumes", async () => {
    const u = await signup();
    const target = freshEmail("new");
    const h = holdFirst("verify-write", target);
    try {
      const v = verify(u.first.token);
      expect(await waitFor(h.reached)).toBe(true); // premise: the interleaving was really forced
      const c = changeReq(u.jwt, target);
      await settledOrAfter(c, 2500);
      h.release();
      const [rv, rc] = await Promise.all([v, c]);
      h.restore();
      await assertConsistent(u, target, rv, rc);
    } finally {
      h.restore();
    }
  });

  it("change request is paused just before it claims pendingEmail; verify runs; the claim resumes", async () => {
    const u = await signup();
    const target = freshEmail("new");
    const h = holdFirst("claim-write", target);
    try {
      const c = changeReq(u.jwt, target);
      expect(await waitFor(h.reached)).toBe(true); // premise
      const v = verify(u.first.token);
      await settledOrAfter(v, 2500);
      h.release();
      const [rv, rc] = await Promise.all([v, c]);
      h.restore();
      await assertConsistent(u, target, rv, rc);
    } finally {
      h.restore();
    }
  });

  it("change request's send is held open; the initial link is clicked; the send completes", async () => {
    const u = await signup();
    const target = freshEmail("new");
    const g = gate();
    script = [{ wait: g.p, outcome: "ok" }];
    const c = changeReq(u.jwt, target);
    expect(await waitFor(() => attempted.length >= 1)).toBe(true);
    const v = verify(u.first.token);
    await settledOrAfter(v, 2500);
    g.open();
    const [rv, rc] = await Promise.all([v, c]);
    await assertConsistent(u, target, rv, rc);
  });

  it("fired in the same tick, 30 fresh users, alternating order", async () => {
    const bad: string[] = [];
    for (let i = 0; i < 30; i++) {
      const u = await signup();
      const target = freshEmail("new");
      let v: Promise<any>, c: Promise<any>;
      if (i % 2) {
        c = changeReq(u.jwt, target);
        v = verify(u.first.token);
      } else {
        v = verify(u.first.token);
        c = changeReq(u.jwt, target);
      }
      const [rv, rc] = await Promise.all([v, c]);
      try {
        await assertConsistent(u, target, rv, rc);
      } catch (e) {
        bad.push(`iter ${i}: ${String((e as Error).message).slice(0, 700)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("11 token stored with a null expiry", () => {
  it("token + emailVerificationExpires: null + no pendingEmail: resend is 200 and the delivered link verifies", async () => {
    const u = await signup();
    await User.collection.updateOne(
      { _id: u.id },
      { $set: { emailVerificationExpires: null }, $unset: { pendingEmail: "" } }
    );
    const pre = await byId(u.id);
    expect(pre.emailVerificationToken).toBeTruthy();
    expect(pre.emailVerificationExpires).toBeNull();
    expect(pre.pendingEmail ?? null).toBeNull();
    const r = await resend(u.jwt);
    expect({ status: r.status, message: r.body.message }).toMatchObject({ status: 200 });
    expect(delivered.map((m) => m.to)).toEqual([u.email]);
    expect((await verify(delivered[0].token)).status).toBe(200);
    expect((await byId(u.id)).isVerified).toBe(true);
  });
});

describe("copy", () => {
  it("initial email does not promise that every email ever sent works", async () => {
    const u = await signup();
    const t = u.first.html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(t).toMatch(/24 hours (after|from) (the |our |your )?(most recent|latest|last|newest)/i);
    expect(t).not.toMatch(/(every|any|all( of)?( the)?) (verification )?(emails?|links?)( (we('ve| have)? (ever )?sent|ever sent|you('ve| have)? (ever )?received))?,? (will |still )?(works?|is valid|are valid|remains? valid)/i);
    expect(t).not.toMatch(/(can|may) (only )?be used (only )?once|single[- ]use|one[- ]time (use|link)/i);
  });
});
