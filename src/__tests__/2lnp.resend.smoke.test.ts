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

describe("2lnp resend verification smoke", () => {
  it("resends the same token, and the first emailed link still verifies", async () => {
    mockSend.mockResolvedValue({ data: { id: "email-1" }, error: null });
    const email = "smoke2lnp@example.com";

    const signup = await request(app)
      .post("/api/users/auth")
      .send({ email, password: "password123" });
    expect(signup.status).toBe(200);

    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post("/api/users/resend-verification")
        .set("Authorization", `Bearer ${signup.body.token}`);
      expect(res.status).toBe(200);
    }

    const tokens = mockSend.mock.calls
      .map((call) => call[0])
      .filter((mail) => mail.to === email)
      .map((mail) => /token=([a-f0-9]+)/.exec(mail.html)?.[1]);
    expect(tokens).toHaveLength(3);
    expect(tokens[0]).toBeTruthy();
    expect(new Set(tokens).size).toBe(1);
    expect((await User.findOne({ email }))?.emailVerificationToken).toBe(tokens[0]);

    const verify = await request(app).post("/api/users/verify-email").send({ token: tokens[0] });
    expect(verify.status).toBe(200);
    expect((await User.findOne({ email }))?.isVerified).toBe(true);
  });
});
