process.env.JWT_SECRET = "test-jwt-secret";
process.env.RESEND_API_KEY = "test-key";

const mockSend = jest.fn();
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: mockSend } })),
}));
jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockReturnValue({}),
}));
jest.mock("bcrypt", () => ({
  hash: (password: string) => Promise.resolve(`hashed_${password}`),
  compare: (password: string, hash: string) => Promise.resolve(hash === `hashed_${password}`),
}));

import request from "supertest";
import app from "../app";
import User from "../models/User";
import * as emailService from "../services/emailService";
import * as analyticsService from "../services/analyticsService";

type Mail = { to: string; html: string };
const ok = { data: { id: "email-1" }, error: null };
const failed = { data: null, error: { message: "provider down" } };
let delivered: { to: string; token?: string }[] = [];
const deliver = (mail: Mail) => {
  delivered.push({ to: mail.to, token: /token=([a-f0-9]+)/.exec(mail.html)?.[1] });
  return ok;
};
const succeed = () => mockSend.mockImplementation(async (mail: Mail) => deliver(mail));
const fail = () => mockSend.mockImplementation(async () => failed);

let seq = 0;
const signup = async () => {
  const email = `fix1-2lnp-${++seq}@example.com`;
  const res = await request(app)
    .post("/api/users/auth")
    .set("X-Forwarded-For", `198.19.0.${seq}`)
    .send({ email, password: "password123" });
  expect(res.status).toBe(200);
  return { email, jwt: res.body.token as string };
};
const resend = (jwt: string) =>
  request(app).post("/api/users/resend-verification").set("Authorization", `Bearer ${jwt}`);
const changeEmail = (jwt: string, newEmail: string) =>
  request(app)
    .post("/api/users/email-change/request")
    .set("X-Forwarded-For", `198.19.1.${++seq}`)
    .set("Authorization", `Bearer ${jwt}`)
    .send({ newEmail });
const verify = (token?: string) => request(app).post("/api/users/verify-email").send({ token });
const verifyChange = (token?: string) =>
  request(app).post("/api/users/email-change/verify").send({ token });
// Runs `interfere` immediately before the controller's next findOneAndUpdate hits the DB,
// i.e. after any reads it has already made.
const beforeNextClaim = (interfere: () => Promise<unknown>) => {
  const original = User.findOneAndUpdate.bind(User) as (...args: any[]) => any;
  return jest.spyOn(User, "findOneAndUpdate").mockImplementationOnce(((...args: any[]) =>
    (async () => {
      await interfere();
      return await original(...args);
    })()) as any);
};
const fields = async (email: string) => {
  const u = await User.findOne({ email }).lean();
  return {
    token: u?.emailVerificationToken,
    expires: u?.emailVerificationExpires,
    pendingEmail: u?.pendingEmail,
    isVerified: u?.isVerified,
  };
};
const expire = (email: string) =>
  User.collection.updateOne(
    { email },
    { $set: { emailVerificationExpires: new Date(Date.now() - 5000) } }
  );

describe("2lnp fix pass 1", () => {
  beforeEach(() => {
    mockSend.mockReset();
    succeed();
    delivered = [];
  });

  it("email-change send failure keeps the claimed state, and a retry re-claims (not 409)", async () => {
    const u = await signup();
    const target = "fix1-retry-target@example.com";
    const before = await fields(u.email);

    fail();
    expect((await changeEmail(u.jwt, target)).status).toBe(500);
    expect(mockSend).toHaveBeenCalledTimes(2); // signup + the failed send
    const claimed = await fields(u.email);
    expect(claimed.pendingEmail).toBe(target);
    expect(claimed.token).toBeTruthy();
    expect(claimed.token).not.toBe(before.token);

    succeed();
    delivered = [];
    expect((await changeEmail(u.jwt, target)).status).toBe(200);
    const retried = await fields(u.email);
    expect(retried.pendingEmail).toBe(target);
    expect(retried.token).not.toBe(claimed.token);
    expect(delivered).toEqual([{ to: target, token: retried.token }]);
  });

  it("the user's own pendingEmail does not block requesting that address again", async () => {
    const u = await signup();
    const target = "fix1-own-pending@example.com";
    expect((await changeEmail(u.jwt, target)).status).toBe(200);
    expect((await changeEmail(u.jwt, target)).status).toBe(200);
  });

  it("the user's own current email is still rejected", async () => {
    const u = await signup();
    expect((await changeEmail(u.jwt, u.email)).status).toBe(400);
    expect((await fields(u.email)).pendingEmail).toBeUndefined();
  });

  it("another user's pendingEmail still blocks with 409", async () => {
    const a = await signup();
    const b = await signup();
    const target = "fix1-contested@example.com";
    expect((await changeEmail(a.jwt, target)).status).toBe(200);
    expect((await changeEmail(b.jwt, target)).status).toBe(409);
    expect((await fields(b.email)).pendingEmail).toBeUndefined();
  });

  it("rotate-path send failure keeps the claimed token, and the retry re-sends that same token", async () => {
    const u = await signup();
    await expire(u.email);
    const before = await fields(u.email);

    fail();
    expect((await resend(u.jwt)).status).toBe(500);
    const claimed = await fields(u.email);
    expect(claimed.token).toBeTruthy();
    expect(claimed.token).not.toBe(before.token);
    expect(claimed.expires!.getTime()).toBeGreaterThan(Date.now());

    succeed();
    delivered = [];
    expect((await resend(u.jwt)).status).toBe(200);
    expect(delivered).toEqual([{ to: u.email, token: claimed.token }]);
    expect((await verify(claimed.token)).status).toBe(200);
  });

  it("a claimant's failed send does not affect an overlapping resend of its token", async () => {
    const u = await signup();
    await expire(u.email);
    delivered = [];

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let firstStarted!: () => void;
    let secondStarted!: () => void;
    const first = new Promise<void>((r) => (firstStarted = r));
    const second = new Promise<void>((r) => (secondStarted = r));
    mockSend
      .mockImplementationOnce(async () => {
        firstStarted();
        await new Promise<void>((r) => (releaseFirst = r));
        return failed;
      })
      .mockImplementationOnce(async (mail: Mail) => {
        secondStarted();
        await new Promise<void>((r) => (releaseSecond = r));
        return deliver(mail);
      });

    // .then() dispatches the supertest request
    const a = resend(u.jwt).then((r) => r.status);
    await first;
    const claimedToken = (await fields(u.email)).token;
    const b = resend(u.jwt).then((r) => r.status);
    await second;

    releaseFirst();
    expect(await a).toBe(500);
    expect((await fields(u.email)).token).toBe(claimedToken);
    releaseSecond();
    expect(await b).toBe(200);

    expect(delivered.map((m) => m.token)).toEqual([claimedToken]);
    expect((await verify(claimedToken)).status).toBe(200);
  });

  it("failed resends do not count against the 3-per-10-minute limit", async () => {
    const u = await signup();
    fail();
    for (let i = 0; i < 4; i++) {
      expect((await resend(u.jwt)).status).toBe(500);
    }
    succeed();
    for (let i = 0; i < 3; i++) {
      expect((await resend(u.jwt)).status).toBe(200);
    }
    expect((await resend(u.jwt)).status).toBe(429);
  });

  describe("single-write verification", () => {
    afterEach(() => jest.restoreAllMocks());

    const pendingChange = async (target: string) => {
      const u = await signup();
      expect((await changeEmail(u.jwt, target)).status).toBe(200);
      return { ...u, token: (await fields(u.email)).token as string };
    };

    it("verify-email consumes the token in one findOneAndUpdate, with no save()", async () => {
      const u = await signup();
      const { token } = await fields(u.email);
      const claim = jest.spyOn(User, "findOneAndUpdate");
      const save = jest.spyOn(User.prototype, "save");
      const admin = jest.spyOn(emailService, "sendAdminUserVerifiedEmail").mockResolvedValue(undefined as any);
      const event = jest.spyOn(analyticsService, "captureLifecycleEvent").mockImplementation((() => undefined) as any);

      const res = await verify(token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: "Email verified successfully." });
      expect(claim).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(await fields(u.email)).toEqual({ isVerified: true });
      expect(admin).toHaveBeenCalledTimes(1);
      expect(admin).toHaveBeenCalledWith(u.email, false);
      expect(event).toHaveBeenCalledTimes(1);
      expect(event).toHaveBeenCalledWith(expect.objectContaining({ email: u.email }), "email_verified");
    });

    it("two concurrent verifies of one token: one succeeds, one event, one notification", async () => {
      const u = await signup();
      const { token } = await fields(u.email);
      const admin = jest.spyOn(emailService, "sendAdminUserVerifiedEmail").mockResolvedValue(undefined as any);
      const event = jest.spyOn(analyticsService, "captureLifecycleEvent").mockImplementation((() => undefined) as any);

      const statuses = (await Promise.all([verify(token), verify(token)])).map((r) => r.status);
      expect(statuses.sort()).toEqual([200, 400]);
      expect(admin).toHaveBeenCalledTimes(1);
      expect(event).toHaveBeenCalledTimes(1);
    });

    it("verify-email loses to an email change that lands first, and leaves that claim intact", async () => {
      const u = await signup();
      const { token } = await fields(u.email);
      beforeNextClaim(() =>
        User.collection.updateOne(
          { email: u.email },
          { $set: { pendingEmail: "fix1-newer@example.com", emailVerificationToken: "newer-token" } }
        )
      );

      const res = await verify(token);
      expect(res.status).toBe(400);
      expect(await fields(u.email)).toMatchObject({
        token: "newer-token",
        pendingEmail: "fix1-newer@example.com",
        isVerified: false,
      });
    });

    it("email-change/verify applies the change and clears all three fields, with no save()", async () => {
      const target = "fix1-apply@example.com";
      const u = await pendingChange(target);
      const save = jest.spyOn(User.prototype, "save");
      const admin = jest.spyOn(emailService, "sendAdminUserVerifiedEmail").mockResolvedValue(undefined as any);
      const event = jest.spyOn(analyticsService, "captureLifecycleEvent");

      const res = await verifyChange(u.token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        message: "Email updated successfully. Please sign in again.",
        shouldLogout: true,
      });
      expect(save).not.toHaveBeenCalled();
      expect(await fields(target)).toEqual({ isVerified: true });
      expect(await User.countDocuments({ email: u.email })).toBe(0);
      expect(admin).toHaveBeenCalledTimes(1);
      expect(admin).toHaveBeenCalledWith(target, true);
      expect(event).not.toHaveBeenCalled();
    });

    it.each([
      ["the token is replaced", { emailVerificationToken: "newer-token" }],
      ["pendingEmail is replaced under the same token", { pendingEmail: "fix1-other@example.com" }],
      ["the link expires", { emailVerificationExpires: new Date(0) }],
    ])("email-change/verify does not apply when %s after the read", async (_name, change) => {
      const u = await pendingChange("fix1-stale@example.com");
      let after: Awaited<ReturnType<typeof fields>> | undefined;
      beforeNextClaim(async () => {
        await User.collection.updateOne({ email: u.email }, { $set: change });
        after = await fields(u.email);
      });
      const admin = jest.spyOn(emailService, "sendAdminUserVerifiedEmail");

      const res = await verifyChange(u.token);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("Invalid or expired verification link");
      expect(after).toBeDefined();
      expect(await fields(u.email)).toEqual(after);
      expect(admin).not.toHaveBeenCalled();
    });

    it("email-change/verify returns 409 and clears the link when the address is already taken", async () => {
      const target = "fix1-taken@example.com";
      const u = await pendingChange(target);
      await User.collection.insertOne({ email: target, password: "x" });

      const res = await verifyChange(u.token);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("Another account already uses this email");
      expect(await fields(u.email)).toEqual({ isVerified: false });
    });

    it("email-change/verify maps an address taken after the pre-check to the same 409", async () => {
      await User.init();
      await User.collection.createIndex({ email: 1 }, { unique: true });
      const target = "fix1-taken-late@example.com";
      const u = await pendingChange(target);
      beforeNextClaim(() => User.collection.insertOne({ email: target, password: "x" }));
      const admin = jest.spyOn(emailService, "sendAdminUserVerifiedEmail");

      const res = await verifyChange(u.token);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("Another account already uses this email");
      expect(await fields(u.email)).toEqual({ isVerified: false });
      expect(await User.countDocuments({ email: target })).toBe(1);
      expect(admin).not.toHaveBeenCalled();
    });

    it("the 409 cleanup does not wipe a newer email-change claim", async () => {
      const target = "fix1-taken-newer@example.com";
      const u = await pendingChange(target);
      await User.collection.insertOne({ email: target, password: "x" });
      const original = User.updateOne.bind(User) as (...args: any[]) => any;
      jest.spyOn(User, "updateOne").mockImplementationOnce(((...args: any[]) =>
        (async () => {
          await User.collection.updateOne(
            { email: u.email },
            { $set: { pendingEmail: "fix1-newest@example.com", emailVerificationToken: "newest-token" } }
          );
          return await original(...args);
        })()) as any);

      expect((await verifyChange(u.token)).status).toBe(409);
      expect(await fields(u.email)).toMatchObject({
        token: "newest-token",
        pendingEmail: "fix1-newest@example.com",
      });
    });

    it("email-change/verify with a live token and no pendingEmail keeps its own 400", async () => {
      const u = await signup();
      const before = await fields(u.email);
      const res = await verifyChange(before.token);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("No pending email change found");
      expect(await fields(u.email)).toEqual(before);
    });

    it.each([
      ["null", { $set: { emailVerificationExpires: null } }],
      ["absent", { $unset: { emailVerificationExpires: 1 } }],
    ])("a row with a token, expires %s and no pendingEmail can resend and verify", async (_name, update) => {
      const u = await signup();
      await User.collection.updateOne({ email: u.email }, update as any);
      const before = await fields(u.email);
      expect(before.token).toBeTruthy();
      expect(before.pendingEmail).toBeUndefined();

      delivered = [];
      expect((await resend(u.jwt)).status).toBe(200);
      const rotated = await fields(u.email);
      expect(rotated.token).not.toBe(before.token);
      expect(rotated.expires!.getTime()).toBeGreaterThan(Date.now());
      expect(delivered).toEqual([{ to: u.email, token: rotated.token }]);
      expect((await verify(rotated.token)).status).toBe(200);
      expect((await fields(u.email)).isVerified).toBe(true);
    });
  });
});
