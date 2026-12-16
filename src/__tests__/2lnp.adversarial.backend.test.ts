/**
 * onlyjobs-2lnp — independent adversarial tests for email verification.
 * Black box: real app, real routes/controllers/emailService, in-memory Mongo,
 * only the Resend SDK is mocked. Tokens are taken from the HTML the user received.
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
// One server bound to 127.0.0.1 (avoids ephemeral-port collisions with other processes).
const app: http.Server = http.createServer(expressApp);
import User from "../models/User";

jest.setTimeout(30000);

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const INVALID = "Invalid or expired verification link";

type Mail = { to: string; html: string; token: string; subject: string };
/** Emails that were successfully "delivered" (provider accepted them). */
let delivered: Mail[] = [];

const parse = (args: any): Mail | null => {
  const html = String(args?.html ?? "");
  const m = html.match(/token=([A-Za-z0-9._~%-]+)/);
  if (!m) return null;
  const to = Array.isArray(args.to) ? args.to.join(",") : String(args.to);
  return { to, html, token: decodeURIComponent(m[1]), subject: String(args.subject ?? "") };
};

const succeed = (delayMs = 0) =>
  mockSend.mockImplementation(async (args: any) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const mail = parse(args);
    if (mail) delivered.push(mail);
    return { data: { id: "em_ok" }, error: null };
  });

const FAILURES = [
  [
    "resolves {data:null,error}",
    () =>
      mockSend.mockImplementation(async () => ({
        data: null,
        error: { message: "domain not verified", statusCode: 403, name: "validation_error" },
      })),
  ],
  [
    "rejects",
    () =>
      mockSend.mockImplementation(async () => {
        throw new Error("ECONNRESET");
      }),
  ],
] as const;

let seq = 0;
// /auth has its own per-IP limiter; give every signup its own client IP.
let ipSeq = 0;
const nextIp = () => {
  ++ipSeq;
  return `198.18.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
};
const auth = (email: string) => {
  return request(app)
    .post("/api/users/auth")
    .set("X-Forwarded-For", nextIp())
    .send({ email, password: "password123" });
};
const freshEmail = (p = "u") => `${p}${++seq}-${Date.now()}@example.test`;

const waitFor = async (pred: () => boolean, ms = 3000) => {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
};
const mailTo = (email: string) => delivered.filter((m) => m.to.includes(email));

async function signup() {
  const email = freshEmail();
  const res = await auth(email);
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  const arrived = await waitFor(() => mailTo(email).length > 0);
  if (!arrived) throw new Error("signup never delivered an initial verification email");
  // let any post-send persistence settle
  await new Promise((r) => setTimeout(r, 100));
  return { email, jwt: res.body.token as string, first: mailTo(email)[0] };
}

const resend = (jwt: string) =>
  request(app).post("/api/users/resend-verification").set("Authorization", `Bearer ${jwt}`).send({});
const verify = (token: string) =>
  request(app).post("/api/users/verify-email").set("X-Forwarded-For", nextIp()).send({ token });
const changeReq = (jwt: string, newEmail: string) =>
  request(app)
    .post("/api/users/email-change/request")
    .set("X-Forwarded-For", nextIp())
    .set("Authorization", `Bearer ${jwt}`)
    .send({ newEmail });
const changeVerify = (token: string) =>
  request(app).post("/api/users/email-change/verify").set("X-Forwarded-For", nextIp()).send({ token });
const db = (email: string) => User.findOne({ email }).lean<any>();
const expire = (email: string) =>
  User.collection.updateOne(
    { email },
    { $set: { emailVerificationExpires: new Date(Date.now() - 5000) } }
  );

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
  mockSend.mockReset();
  succeed();
});

describe("R1 every delivered verification email verifies", () => {
  it("control: the FIRST email verifies with no resends", async () => {
    const u = await signup();
    const r = await verify(u.first.token);
    expect(r.status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
  });

  it("FIRST token verifies after two resends; DB token unchanged across resends", async () => {
    const u = await signup();
    const t0 = (await db(u.email)).emailVerificationToken;
    expect(t0).toBeTruthy();

    expect((await resend(u.jwt)).status).toBe(200);
    expect((await db(u.email)).emailVerificationToken).toBe(t0);
    expect((await resend(u.jwt)).status).toBe(200);
    expect((await db(u.email)).emailVerificationToken).toBe(t0);

    expect(mailTo(u.email)).toHaveLength(3);
    const r = await verify(u.first.token);
    expect(r.status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
  });

  it.each([0, 1, 2, 3])("email #%i of 4 (signup + 3 resends) verifies on its own", async (i) => {
    const u = await signup();
    for (let n = 0; n < 3; n++) expect((await resend(u.jwt)).status).toBe(200);
    const mails = mailTo(u.email);
    expect(mails).toHaveLength(4);
    expect((await verify(mails[i].token)).status).toBe(200);
  });

  it("resend while live re-sends the same token (as received)", async () => {
    const u = await signup();
    expect((await resend(u.jwt)).status).toBe(200);
    expect(mailTo(u.email)[1].token).toBe(u.first.token);
  });

  it("successful resend of a nearly-expired live token gives it 24h from this email (R1+R11)", async () => {
    const u = await signup();
    await User.collection.updateOne(
      { email: u.email },
      { $set: { emailVerificationExpires: new Date(Date.now() + 2 * MIN) } }
    );
    const before = Date.now();
    expect((await resend(u.jwt)).status).toBe(200);
    const exp = new Date((await db(u.email)).emailVerificationExpires).getTime();
    expect(exp).toBeGreaterThan(before + 24 * HOUR - MIN);
    expect(exp).toBeLessThan(Date.now() + 24 * HOUR + MIN);
  });

  it("two concurrent resends on a live token both deliver the original token", async () => {
    const u = await signup();
    succeed(250);
    const rs = await Promise.all([resend(u.jwt), resend(u.jwt)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(mailTo(u.email).map((m) => m.token)).toEqual(Array(3).fill(u.first.token));
  });

  it("two concurrent resends after expiry (double click): every delivered new email carries a working token", async () => {
    const u = await signup();
    await expire(u.email);
    delivered = [];
    succeed(400);
    const rs = await Promise.all([resend(u.jwt), resend(u.jwt)]);
    const mails = mailTo(u.email);
    expect(rs.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    expect(mails.length).toBeGreaterThan(0);
    const stored = (await db(u.email)).emailVerificationToken;
    // Every email the user received must hold a token that verifies. Click any link that
    // differs from the stored token first, to show what the user actually experiences.
    const deadLinks: { status: number; message: string }[] = [];
    for (const m of mails.filter((x) => x.token !== stored)) {
      const v = await verify(m.token);
      if (v.status !== 200) deadLinks.push({ status: v.status, message: v.body.message });
    }
    expect({ resendStatuses: rs.map((r) => r.status), delivered: mails.length, deadLinks }).toEqual({
      resendStatuses: rs.map((r) => r.status),
      delivered: mails.length,
      deadLinks: [],
    });
  });
});

describe("R2 expired token", () => {
  it("expired token does not verify, even before any resend", async () => {
    const u = await signup();
    await expire(u.email);
    const r = await verify(u.first.token);
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(INVALID);
    expect((await db(u.email)).isVerified).toBe(false);
  });

  it("resend issues a new token that works; the old one does not verify", async () => {
    const u = await signup();
    await expire(u.email);
    expect((await resend(u.jwt)).status).toBe(200);
    const fresh = mailTo(u.email)[1];
    expect(fresh.token).not.toBe(u.first.token);
    expect((await verify(u.first.token)).status).toBe(400);
    expect((await db(u.email)).isVerified).toBe(false);
    expect((await verify(fresh.token)).status).toBe(200);
  });

  it("after rotation, a further resend re-sends the rotated token", async () => {
    const u = await signup();
    await expire(u.email);
    expect((await resend(u.jwt)).status).toBe(200);
    expect((await resend(u.jwt)).status).toBe(200);
    const m = mailTo(u.email);
    expect(m[2].token).toBe(m[1].token);
    expect((await verify(m[1].token)).status).toBe(200);
  });
});

describe.each(FAILURES)("R3/R10 failed send (%s)", (_label, fail) => {
  it("rotate-path: expired token + failed send => 500; next resend re-sends the SAME token the failed attempt stored, and it verifies", async () => {
    const u = await signup();
    await expire(u.email);
    fail();
    const r = await resend(u.jwt);
    expect(mockSend).toHaveBeenCalled();
    expect(r.status).toBe(500);
    const after = await db(u.email);
    expect(after.isVerified).toBe(false);
    const stored = after.emailVerificationToken;
    expect(stored).toBeTruthy();
    expect(stored).not.toBe(u.first.token);
    succeed();
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(mailTo(u.email).map((m) => m.token)).toEqual([stored]);
    expect((await db(u.email)).emailVerificationToken).toBe(stored);
    expect((await verify(stored)).status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
  });

  // Ruling F4: persist-first is deliberate, so a failed reuse send MAY leave the expiry extended.
  it("reuse-path: live token + failed send => 500, token unchanged, earlier link still verifies", async () => {
    const u = await signup();
    await User.collection.updateOne(
      { email: u.email },
      { $set: { emailVerificationExpires: new Date(Date.now() + HOUR) } }
    );
    const before = await db(u.email);
    fail();
    const r = await resend(u.jwt);
    expect(mockSend).toHaveBeenCalled();
    expect(r.status).toBe(500);
    expect((await db(u.email)).emailVerificationToken).toBe(before.emailVerificationToken);
    expect((await verify(u.first.token)).status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
  });

  it("user with no token at all + failed send => 500; next resend re-sends the SAME token the failed attempt stored, and it verifies", async () => {
    const u = await signup();
    await User.collection.updateOne(
      { email: u.email },
      { $unset: { emailVerificationToken: "", emailVerificationExpires: "" } }
    );
    fail();
    const r = await resend(u.jwt);
    expect(r.status).toBe(500);
    const stored = (await db(u.email)).emailVerificationToken;
    expect(stored).toBeTruthy();
    succeed();
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(mailTo(u.email).map((m) => m.token)).toEqual([stored]);
    expect((await verify(stored)).status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
  });

  // Ruling (b): resend while a change is pending supersedes the change even if its send fails.
  it("email change pending + failed resend => 500, change cancelled, its link rejected; next resend delivers a working link", async () => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    fail();
    expect((await resend(u.jwt)).status).toBe(500);
    expect(mockSend).toHaveBeenCalled();
    expect((await db(u.email)).pendingEmail ?? null).toBeNull();
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await verify(link.token)).status).toBe(400);
    expect((await db(u.email)).isVerified).toBe(false);
    succeed();
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].to).toBe(u.email);
    expect((await changeVerify(link.token)).status).toBe(400);
    expect((await verify(delivered[0].token)).status).toBe(200);
    expect((await db(u.email)).isVerified).toBe(true);
    expect(await db(target)).toBeNull();
  });

  it("R8: signup still returns 200 + token when the initial send fails", async () => {
    fail();
    const email = freshEmail();
    const res = await auth(email);
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(await waitFor(() => mockSend.mock.calls.length > 0)).toBe(true);
    const u = await db(email);
    expect(u).not.toBeNull();
    expect(u.isVerified).toBe(false);
  });

  it("R8: after a failed signup send, a later resend delivers a working link", async () => {
    fail();
    const email = freshEmail();
    const res = await auth(email);
    expect(res.status).toBe(200);
    await waitFor(() => mockSend.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 200));
    succeed();
    expect((await resend(res.body.token)).status).toBe(200);
    expect((await verify(mailTo(email)[0].token)).status).toBe(200);
  });

  it("R9: email-change/request returns 500 when the send fails", async () => {
    const u = await signup();
    mockSend.mockClear();
    fail();
    const r = await changeReq(u.jwt, freshEmail("new"));
    expect(mockSend).toHaveBeenCalled();
    expect(r.status).toBe(500);
  });
});

describe("R4 already verified", () => {
  it("resend returns 400, sends no email, writes no token", async () => {
    const u = await signup();
    expect((await verify(u.first.token)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200)); // let post-verify admin mail settle
    const before = await db(u.email);
    mockSend.mockClear();
    const r = await resend(u.jwt);
    expect(r.status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
    const after = await db(u.email);
    expect(after.emailVerificationToken ?? null).toBeNull();
    expect(after.emailVerificationExpires ?? null).toBeNull();
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it("verified user with an email change pending: resend is 400 and does not destroy the pending change", async () => {
    const u = await signup();
    expect((await verify(u.first.token)).status).toBe(200);
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    const before = await db(u.email);
    mockSend.mockClear();
    expect((await resend(u.jwt)).status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
    const after = await db(u.email);
    expect(after.emailVerificationToken).toBe(before.emailVerificationToken);
    expect(after.pendingEmail).toBe(before.pendingEmail);
    expect((await changeVerify(link.token)).status).toBe(200);
  });
});

describe("R5 single use", () => {
  it("same token fails the second time", async () => {
    const u = await signup();
    expect((await verify(u.first.token)).status).toBe(200);
    const again = await verify(u.first.token);
    expect(again.status).toBe(400);
    expect(again.body.message).toBe(INVALID);
  });

  it("after verifying via a later email, the first email's link is dead", async () => {
    const u = await signup();
    expect((await resend(u.jwt)).status).toBe(200);
    expect((await verify(mailTo(u.email)[1].token)).status).toBe(200);
    expect((await verify(u.first.token)).status).toBe(400);
  });

  it("a consumed initial token cannot be replayed at email-change/verify", async () => {
    const u = await signup();
    expect((await verify(u.first.token)).status).toBe(200);
    expect((await changeVerify(u.first.token)).status).toBe(400);
  });
});

describe("R6 email-change separation", () => {
  it("email-change token does not verify via /verify-email but works via /email-change/verify", async () => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    expect(link).toBeDefined();
    expect((await db(u.email)).pendingEmail).toBe(target);
    const bad = await verify(link.token);
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe(INVALID);
    expect((await db(u.email)).isVerified).toBe(false);
    expect((await changeVerify(link.token)).status).toBe(200);
    expect(await db(target)).not.toBeNull();
  });

  it("initial token (delivered to the OLD inbox) cannot complete an email change", async () => {
    const u = await signup();
    expect((await changeReq(u.jwt, freshEmail("new"))).status).toBe(200);
    expect((await changeVerify(u.first.token)).status).toBe(400);
    expect(await db(u.email)).not.toBeNull();
  });

  it("resend while a change is pending mails the CURRENT email, clears pendingEmail, and that link verifies", async () => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].to).toBe(u.email);
    expect((await db(u.email)).pendingEmail ?? null).toBeNull();
    expect((await verify(delivered[0].token)).status).toBe(200);
  });

  it("resend while a change is pending must NOT reuse the token mailed to the new address", async () => {
    const u = await signup();
    const target = freshEmail("attacker");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    expect((await resend(u.jwt)).status).toBe(200);
    const resent = mailTo(u.email).slice(-1)[0];
    expect(resent.token).not.toBe(link.token);
    // the holder of the *new* inbox must not be able to verify the *current* address
    expect((await verify(link.token)).status).toBe(400);
    expect((await db(u.email)).isVerified).toBe(false);
  });

  it("after resend cleared the pending change, the old email-change link no longer works", async () => {
    const u = await signup();
    const target = freshEmail("new");
    expect((await changeReq(u.jwt, target)).status).toBe(200);
    const link = mailTo(target)[0];
    expect((await resend(u.jwt)).status).toBe(200);
    expect((await changeVerify(link.token)).status).toBe(400);
  });
});

describe("R7 rate limit on /resend-verification", () => {
  afterEach(() => {
    (Date.now as any).mockRestore?.();
  });

  it("4th request within 10 minutes is 429 with a human-readable JSON message and sends nothing", async () => {
    const u = await signup();
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(200);
    mockSend.mockClear();
    const r = await resend(u.jwt);
    expect(r.status).toBe(429);
    expect(r.headers["content-type"]).toMatch(/json/);
    expect(typeof r.body.message).toBe("string");
    expect(r.body.message).toMatch(/[a-z]+ [a-z]+/i);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("user B is not throttled by user A (same IP)", async () => {
    const a = await signup();
    const b = await signup();
    for (let i = 0; i < 3; i++) expect((await resend(a.jwt)).status).toBe(200);
    expect((await resend(a.jwt)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await resend(b.jwt)).status).toBe(200);
    expect((await resend(b.jwt)).status).toBe(429);
  });

  it("changing X-Forwarded-For does not buy the same user more requests", async () => {
    const u = await signup();
    for (let i = 0; i < 3; i++) {
      expect((await resend(u.jwt).set("X-Forwarded-For", `10.0.0.${i + 1}`)).status).toBe(200);
    }
    expect((await resend(u.jwt).set("X-Forwarded-For", "10.0.0.99")).status).toBe(429);
  });

  it("a fresh JWT for the same user does not buy more requests", async () => {
    const u = await signup();
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const jwtLib = require("jsonwebtoken");
    const id = (await db(u.email))._id.toString();
    const other = jwtLib.sign({ id, nonce: "x" }, process.env.JWT_SECRET, { expiresIn: "1h" });
    expect(other).not.toBe(u.jwt);
    expect((await resend(other)).status).toBe(429);
  });

  it("parallel burst of 6 lets through exactly 3", async () => {
    const u = await signup();
    const rs = await Promise.all(Array.from({ length: 6 }, () => resend(u.jwt)));
    expect(rs.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it("is still blocked at 9 minutes and allowed again after the 10-minute window", async () => {
    const u = await signup();
    const t0 = Date.now();
    let now = t0;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    for (let i = 0; i < 3; i++) expect((await resend(u.jwt)).status).toBe(200);
    now = t0 + 9 * MIN;
    expect((await resend(u.jwt)).status).toBe(429);
    now = t0 + 10 * MIN + 5000;
    expect((await resend(u.jwt)).status).toBe(200);
  });
});

describe("R11 initial-verification email copy", () => {
  const text = (html: string) =>
    html.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");

  const check = (html: string) => {
    const t = text(html);
    expect(t).not.toMatch(/(can|may) (only )?be used (only )?once/i);
    expect(t).not.toMatch(/single[- ]use|one[- ]time (use|link)/i);
    expect(t).toMatch(/24 hours/i);
    expect(t).toMatch(/24 hours (after|from) (the |our |your )?(most recent|latest|last|newest)/i);
  };

  it("signup email", async () => {
    const u = await signup();
    check(u.first.html);
  });

  it("resent email", async () => {
    const u = await signup();
    expect((await resend(u.jwt)).status).toBe(200);
    check(mailTo(u.email)[1].html);
  });

  it("email after rotation", async () => {
    const u = await signup();
    await expire(u.email);
    expect((await resend(u.jwt)).status).toBe(200);
    check(mailTo(u.email)[1].html);
  });
});
