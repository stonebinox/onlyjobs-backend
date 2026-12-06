// y7c2 adversarial: defaults (AC1, AC2) + explicit-value preservation. Literal 60 everywhere.
process.env.JWT_SECRET = "y7c2-secret";
delete process.env.MONGODB_URI;
delete process.env.MONGO_URI;

jest.mock("../services/emailService", () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(true) }));
jest.mock("../services/analyticsService", () => new Proxy({}, { get: () => jest.fn() }));

import request from "supertest";
import mongoose from "mongoose";
import app from "../app";
import User from "../models/User";
import { generateToken } from "../utils/generateToken";

const raw = () => mongoose.connection.collection("users");

describe("y7c2 AC1: backend User model default (raw read)", () => {
  it("insert via model w/o minScore stores 60 (not 30, not missing)", async () => {
    const u = await User.create({ email: "a@x.com", password: "pw12345678" });
    const doc = await raw().findOne({ _id: u._id });
    expect(doc!.preferences.minScore).toBe(60);
  });
  it("insert with explicit preferences but no minScore still stores 60", async () => {
    const u = await User.create({ email: "b@x.com", password: "pw12345678", preferences: { remoteOnly: true } });
    const doc = await raw().findOne({ _id: u._id });
    expect(doc!.preferences.minScore).toBe(60);
  });
  it.each([0, 30, 40, 59, 65, 70, 95, 100])("explicit %p is stored as-is", async (v) => {
    const u = await User.create({ email: `e${v}@x.com`, password: "pw12345678", preferences: { minScore: v } });
    const doc = await raw().findOne({ _id: u._id });
    expect(doc!.preferences.minScore).toBe(v);
  });
});

describe("y7c2 AC1: signup path", () => {
  it("POST /api/users/auth with new email stores raw minScore 60", async () => {
    const res = await request(app).post("/api/users/auth").send({ email: "new@x.com", password: "Passw0rd!123" });
    expect([200, 201]).toContain(res.status);
    const doc = await raw().findOne({ email: "new@x.com" });
    expect(doc).not.toBeNull();
    expect(doc!.preferences.minScore).toBe(60);
  });
});

describe("y7c2 AC2: factory reset", () => {
  it.each([0, 30, 85])("resets stored %p -> 60", async (v) => {
    const u = await User.create({ email: `fr${v}@x.com`, password: "pw12345678", isVerified: true, preferences: { minScore: v } });
    const res = await request(app).post("/api/users/factory-reset").set("Authorization", `Bearer ${generateToken(u.id)}`).send({});
    expect(res.status).toBeLessThan(300);
    const doc = await raw().findOne({ _id: u._id });
    expect(doc!.preferences.minScore).toBe(60);
  });
  it("resets a user whose minScore was unset to 60 (not missing)", async () => {
    const u = await User.create({ email: "frm@x.com", password: "pw12345678", isVerified: true });
    await raw().updateOne({ _id: u._id }, { $unset: { "preferences.minScore": "" } });
    const res = await request(app).post("/api/users/factory-reset").set("Authorization", `Bearer ${generateToken(u.id)}`).send({});
    expect(res.status).toBeLessThan(300);
    expect((await raw().findOne({ _id: u._id }))!.preferences.minScore).toBe(60);
  });
});

describe("y7c2 AC4/validation: preferences endpoint honours explicit values", () => {
  const put = (id: string, body: object) =>
    request(app).put("/api/users/preferences").set("Authorization", `Bearer ${generateToken(id)}`).send(body);
  it.each([0, 30, 59, 60, 100])("PUT minScore %p stored raw as %p (0 not coerced to default)", async (v) => {
    const u = await User.create({ email: `p${v}@x.com`, password: "pw12345678", isVerified: true });
    const res = await put(u.id, { minScore: v });
    expect(res.status).toBeLessThan(300);
    expect((await raw().findOne({ _id: u._id }))!.preferences.minScore).toBe(v);
  });
  it.each([-1, 101])("PUT minScore %p still rejected (range 0-100 unchanged) and value unchanged", async (v) => {
    const u = await User.create({ email: `pr${v}@x.com`, password: "pw12345678", isVerified: true, preferences: { minScore: 70 } });
    const res = await put(u.id, { minScore: v });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await raw().findOne({ _id: u._id }))!.preferences.minScore).toBe(70);
  });
});
