// y7c2 adversarial: on-demand match (AC5). Not a threshold gate: always persists + charges $0.05.
// Only the internal minScore fallback (rejection-enforcement cap) moves to 60 for null/missing users.
process.env.JWT_SECRET = "y7c2-secret";
process.env.REJECTION_BLOCKS_ENABLED = "true";
delete process.env.MONGODB_URI;

jest.mock("../services/emailService", () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(true) }));
jest.mock("../services/analyticsService", () => new Proxy({}, { get: () => jest.fn() }));
jest.mock("../services/userService", () => ({ ...jest.requireActual("../services/userService"), getUserQnA: jest.fn().mockResolvedValue([]) }));
jest.mock("../services/matchingService", () => ({ ...jest.requireActual("../services/matchingService"), matchUserToJob: jest.fn() }));

import request from "supertest";
import mongoose from "mongoose";
import app from "../app";
import User from "../models/User";
import JobListing from "../models/JobListing";
import MatchRecord from "../models/MatchRecord";
import Transaction from "../models/Transaction";
import RejectionSignal from "../models/RejectionSignal";
import { generateToken } from "../utils/generateToken";
import { companyKey } from "../utils/companyHistory";
import { matchUserToJob } from "../services/matchingService";

const raw = () => mongoose.connection.collection("users");
const resume = { summary: "Senior engineer with lots of experience", skills: ["ts"], experience: ["did things"], education: ["BS"] };
let n = 0;
const mkJob = (company = "Plainco") => JobListing.create({ title: "Engineer", company, location: ["Remote"], source: "RemoteOK", description: "d", url: `https://x.test/${++n}-${Date.now()}`, postedDate: new Date(), scrapedDate: new Date() });

async function mkUser(minScore: "missing" | "null" | number) {
  const u = await User.create({ email: `od${n++}@x.com`, password: "pw12345678", isVerified: true, walletBalance: 5, resume });
  if (minScore === "missing") await raw().updateOne({ _id: u._id }, { $unset: { "preferences.minScore": "" } });
  else if (minScore === "null") await raw().updateOne({ _id: u._id }, { $set: { "preferences.minScore": null } });
  else await raw().updateOne({ _id: u._id }, { $set: { "preferences.minScore": minScore } });
  return u;
}
const post = (uid: string, jobId: string) =>
  request(app).post(`/api/jobs/${jobId}/match`).set("Authorization", `Bearer ${generateToken(uid)}`).send({});
const mockScore = (s: number) =>
  (matchUserToJob as jest.Mock).mockResolvedValue({ matchScore: s, verdict: "Strong match", reasoning: "r", freshness: "Fresh", violatedSignalIds: [] });

async function blockCompany(u: any, job: any) {
  const m = await MatchRecord.create({ userId: u._id, jobId: job._id, matchScore: 80, verdict: "v", reasoning: "r" });
  await RejectionSignal.create({
    userId: u._id, matchId: m._id, jobId: job._id, source: "skip", category: "other", company: job.company,
    companyKey: companyKey(job.company), title: job.title, roleKey: "engineer", scope: "company", duration: "permanent",
    status: "active", analysisStatus: "ok",
  });
  await MatchRecord.deleteOne({ _id: m._id });
}

beforeEach(() => (matchUserToJob as jest.Mock).mockReset());

describe("y7c2 AC5: on-demand is not a gate (charges + persists at any score)", () => {
  it.each([["missing", 5], ["null", 45], ["missing", 59], [60, 5], [30, 45], [0, 5], [95, 10]] as const)(
    "minScore=%p score=%p -> persisted unskipped and $0.05 debit", async (ms, score) => {
      const u = await mkUser(ms as any);
      const job = await mkJob();
      mockScore(score);
      const res = await post(u.id, job.id);
      expect(res.status).toBeLessThan(300);
      const rec = await MatchRecord.findOne({ userId: u._id, jobId: job._id });
      expect(rec).not.toBeNull();
      expect(rec!.matchScore).toBe(score);
      const after = await raw().findOne({ _id: u._id });
      expect(after!.walletBalance).toBeCloseTo(4.95, 5);
      expect(await Transaction.countDocuments({ userId: u._id, type: "debit" })).toBe(1);
    });
});

describe("y7c2 AC5: fallback minScore for rejection cap (cap = minScore-1)", () => {
  const run = async (ms: "missing" | "null" | number, score: number) => {
    const u = await mkUser(ms);
    const job = await mkJob("Blockedco");
    await blockCompany(u, job);
    mockScore(score);
    const res = await post(u.id, job.id);
    expect(res.status).toBeLessThan(300);
    return (await MatchRecord.findOne({ userId: u._id, jobId: job._id }))!.matchScore;
  };
  it("missing user, blocked job scoring 90 is capped to 59 (60-1)", async () => expect(await run("missing", 90)).toBe(59));
  it("null user, blocked job scoring 90 is capped to 59 (60-1)", async () => expect(await run("null", 90)).toBe(59));
  it("missing user, blocked job scoring 45 stays 45 (cap never raises)", async () => expect(await run("missing", 45)).toBe(45));
  it("explicit 30 user capped to 29", async () => expect(await run(30, 90)).toBe(29));
  it("explicit 0 user capped to 0 (0 not replaced by 60)", async () => expect(await run(0, 90)).toBe(0));
  it("explicit 70 user capped to 69", async () => expect(await run(70, 90)).toBe(69));
});
