/**
 * onlyjobs-2lnp — independent adversarial tests for the password reset email (R10 + enumeration safety).
 * Black box: real app, real routes/controllers/emailService, in-memory Mongo, only the Resend SDK is mocked.
 * The reset token is taken from the HTML handed to the provider.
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

import http from "http";
import { inspect } from "util";
import request from "supertest";
import mongoose from "mongoose";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const expressApp = require("../app").default;
const app: http.Server = http.createServer(expressApp);
import User from "../models/User";

jest.setTimeout(30000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const waitFor = async (pred: () => boolean, ms = 3000) => {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) return false;
    await sleep(20);
  }
  return true;
};

const succeed = () =>
  mockSend.mockImplementation(async () => ({ data: { id: "em_ok" }, error: null }));

const FAILURES = [
  {
    label: "resolves {data:null,error}",
    providerMessage: "domain not verified",
    arm: () =>
      mockSend.mockImplementation(async () => ({
        data: null,
        error: { message: "domain not verified", statusCode: 403, name: "validation_error" },
      })),
  },
  {
    label: "rejects",
    providerMessage: "ECONNRESET",
    arm: () =>
      mockSend.mockImplementation(async () => {
        throw new Error("ECONNRESET");
      }),
  },
];

let seq = 0;
let ipSeq = 0;
const nextIp = () => {
  ++ipSeq;
  return `198.19.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
};
const freshEmail = (p = "pw") => `${p}${++seq}-${Date.now()}@example.test`;
const makeUser = async () => {
  const email = freshEmail();
  await User.create({ email, password: "hashed_originalpassword", isVerified: true });
  return email;
};

const forgot = (email: string) =>
  request(app).post("/api/users/forgot-password").set("X-Forwarded-For", nextIp()).send({ email });
const reset = (token: string, newPassword: string) =>
  request(app)
    .post("/api/users/reset-password")
    .set("X-Forwarded-For", nextIp())
    .send({ token, newPassword });

/** Wait for a possibly fire-and-forget send to be made, settle, and for its continuations to run. */
async function awaitSendSettled() {
  if (!(await waitFor(() => mockSend.mock.calls.length > 0))) {
    throw new Error("Resend emails.send was never called");
  }
  await Promise.allSettled(mockSend.mock.results.map((r) => r.value));
  await sleep(400);
}

const spies: Record<"log" | "info" | "warn" | "error", jest.SpyInstance> = {} as any;
const lines = (...levels: (keyof typeof spies)[]) =>
  levels.flatMap((l) =>
    spies[l].mock.calls.map((args: unknown[]) =>
      args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 6 }))).join(" ")
    )
  );
const clearLogs = () => Object.values(spies).forEach((s) => s.mockClear());
const claimsSuccess = (l: string) => /sent/i.test(l) && /password reset/i.test(l);

const recipients = () =>
  mockSend.mock.calls.map(([args]: any[]) => (Array.isArray(args.to) ? args.to.join(",") : String(args.to)));
const tokenFromEmail = () => {
  const html = String(mockSend.mock.calls[0][0]?.html ?? "");
  const m = html.match(/token=([A-Za-z0-9._~%-]+)/);
  if (!m) throw new Error(`no token= link in reset email html: ${html.slice(0, 500)}`);
  return decodeURIComponent(m[1]);
};

beforeAll(async () => {
  for (const m of ["log", "error", "warn", "info"] as const) {
    spies[m] = jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  await waitFor(() => mongoose.connection.readyState === 1, 15000);
  await User.init();
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
});

afterAll((done) => {
  app.close(() => done());
});

beforeEach(() => {
  mockSend.mockReset();
  succeed();
  clearLogs();
});

describe("successful send", () => {
  it("control: a non-existent email sends nothing", async () => {
    const res = await forgot(freshEmail("ghost"));
    expect(res.status).toBe(200);
    await sleep(700);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("exactly one email goes, to the user's address", async () => {
    const email = await makeUser();
    const res = await forgot(email);
    expect(res.status).toBe(200);
    await awaitSendSettled();
    expect(recipients()).toEqual([email]);
  });

  it("the token in the email resets the password", async () => {
    const email = await makeUser();
    expect((await forgot(email)).status).toBe(200);
    await awaitSendSettled();
    const token = tokenFromEmail();

    const res = await reset(token, "brandnewpassword1");
    expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
    const after = await User.findOne({ email }).lean<any>();
    expect(after.password).toBe("hashed_brandnewpassword1");
    expect(after.passwordResetToken ?? null).toBeNull();
    expect(after.passwordResetExpires ?? null).toBeNull();
  });

  it("control: a token that was not in the email does not reset the password", async () => {
    const email = await makeUser();
    expect((await forgot(email)).status).toBe(200);
    await awaitSendSettled();
    const token = tokenFromEmail();

    const res = await reset(`${token}x`, "brandnewpassword2");
    expect(res.status).toBe(400);
    expect((await User.findOne({ email }).lean<any>()).password).toBe("hashed_originalpassword");
  });
});

describe.each(FAILURES)("failed send ($label)", ({ arm, providerMessage }) => {
  it("response is identical to the one for a non-existent email", async () => {
    const ghost = await forgot(freshEmail("ghost"));
    const email = await makeUser();
    arm();
    const failed = await forgot(email);
    await awaitSendSettled();
    expect(recipients()).toEqual([email]);
    expect(ghost.status).toBe(200);
    expect({ status: failed.status, body: failed.body }).toEqual({ status: ghost.status, body: ghost.body });
  });

  it("response is identical to the one for a successful send", async () => {
    const okEmail = await makeUser();
    const ok = await forgot(okEmail);
    await awaitSendSettled();
    expect(recipients()).toEqual([okEmail]);

    mockSend.mockReset();
    const email = await makeUser();
    arm();
    const failed = await forgot(email);
    await awaitSendSettled();
    expect(recipients()).toEqual([email]);
    expect(ok.status).toBe(200);
    expect({ status: failed.status, body: failed.body }).toEqual({ status: ok.status, body: ok.body });
  });

  it("R10: no console.log/info line claims the password reset email was sent", async () => {
    const email = await makeUser();
    arm();
    clearLogs();
    await forgot(email);
    await awaitSendSettled();
    expect(recipients()).toEqual([email]);
    expect(lines("log", "info").filter(claimsSuccess)).toEqual([]);
  });

  it("R10: console.error or console.warn mentions the failure", async () => {
    const email = await makeUser();
    arm();
    clearLogs();
    await forgot(email);
    await awaitSendSettled();
    expect(recipients()).toEqual([email]);
    const reported = lines("error", "warn");
    const mentions = reported.filter(
      (l) => l.includes(providerMessage) || (/password reset/i.test(l) && /fail|error|unable|could not/i.test(l))
    );
    expect({ reported, mentioned: mentions.length > 0 }).toEqual({ reported, mentioned: true });
  });
});
