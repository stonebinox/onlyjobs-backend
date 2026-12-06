// y7c2 adversarial: hasVisibleBriefMatch threshold semantics (AC3, AC4)
delete process.env.MONGODB_URI;
import mongoose from "mongoose";
import MatchRecord from "../models/MatchRecord";
import JobListing from "../models/JobListing";
import { hasVisibleBriefMatch } from "../utils/todayEligibility";

const uid = new mongoose.Types.ObjectId();
let n = 0;
const mkJob = () => JobListing.create({ title: "T", company: "C", location: ["Remote"], source: "RemoteOK", description: "d", url: `https://x.test/${++n}-${Date.now()}`, postedDate: new Date(), scrapedDate: new Date() });
const mk = async (score: number, extra: Record<string, unknown> = {}) =>
  MatchRecord.create({ userId: uid, jobId: (await mkJob())._id, matchScore: score, verdict: "v", reasoning: "r", ...extra });

describe("y7c2 hasVisibleBriefMatch", () => {
  // AC3: null/missing (undefined) => 60
  it.each([[undefined], [null]])("minScore %p: score-45 visible match is NOT visible", async (m) => {
    await mk(45);
    expect(await hasVisibleBriefMatch(uid, m as any)).toBe(false);
  });
  it.each([[undefined], [null]])("minScore %p: score-59 NOT visible (boundary)", async (m) => {
    await mk(59);
    expect(await hasVisibleBriefMatch(uid, m as any)).toBe(false);
  });
  it.each([[undefined], [null]])("minScore %p: score-60 visible (boundary, >=)", async (m) => {
    await mk(60);
    expect(await hasVisibleBriefMatch(uid, m as any)).toBe(true);
  });
  it.each([[undefined], [null]])("minScore %p: score-95 visible", async (m) => {
    await mk(95);
    expect(await hasVisibleBriefMatch(uid, m as any)).toBe(true);
  });
  it("string id works too and fallback applies", async () => {
    await mk(45);
    expect(await hasVisibleBriefMatch(uid.toString(), undefined)).toBe(false);
  });
  // AC4: explicit honoured
  it("explicit 30: score-45 visible; score-29 not; score-30 visible", async () => {
    await mk(29);
    expect(await hasVisibleBriefMatch(uid, 30)).toBe(false);
    await mk(30);
    expect(await hasVisibleBriefMatch(uid, 30)).toBe(true);
  });
  it("explicit 30: score-45 visible", async () => {
    await mk(45);
    expect(await hasVisibleBriefMatch(uid, 30)).toBe(true);
  });
  it("explicit 0 is honoured (not replaced by 60): score-5 visible", async () => {
    await mk(5);
    expect(await hasVisibleBriefMatch(uid, 0)).toBe(true);
  });
  it("explicit 0 vs undefined differ on score-5", async () => {
    await mk(5);
    expect(await hasVisibleBriefMatch(uid, 0)).toBe(true);
    expect(await hasVisibleBriefMatch(uid, undefined)).toBe(false);
  });
  it("explicit 70: score-65 not visible; explicit 65: visible", async () => {
    await mk(65);
    expect(await hasVisibleBriefMatch(uid, 70)).toBe(false);
    expect(await hasVisibleBriefMatch(uid, 65)).toBe(true);
  });
  // unchanged semantics
  it("skipped record never visible even if score high (null user)", async () => {
    await mk(90, { skipped: true });
    expect(await hasVisibleBriefMatch(uid, null)).toBe(false);
  });
  it("record older than 15 days not visible", async () => {
    const r = await mk(90);
    await MatchRecord.collection.updateOne({ _id: r._id as any },{ $set: { createdAt: new Date(Date.now() - 16 * 864e5) } });
    expect(await hasVisibleBriefMatch(uid, null)).toBe(false);
  });
  it("other user's record is not visible", async () => {
    await MatchRecord.create({ userId: new mongoose.Types.ObjectId(), jobId: (await mkJob())._id, matchScore: 99, verdict: "v", reasoning: "r" });
    expect(await hasVisibleBriefMatch(uid, null)).toBe(false);
  });
});
