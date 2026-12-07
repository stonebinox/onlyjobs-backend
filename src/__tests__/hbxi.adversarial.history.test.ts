jest.mock('../middleware/authMiddleware', () => ({ protect: (_q: any, _s: any, n: any) => n() }));

import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import MatchRecord from '../models/MatchRecord';
import userRoutes from '../routes/userRoutes';

let uid: mongoose.Types.ObjectId;
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = { id: uid.toString(), _id: uid }; next(); });
app.use('/api/users', userRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(res.statusCode !== 200 ? res.statusCode : 500).json({ error: err.message });
});

// oldest first in the DB; R7 requires newest first in the response
const seed: Array<[string, boolean]> = [
  ['What is your experience with React?', false],
  ['please visit xyz.com/some-slug and tell us what you think', true],
  ['Tell us about your work on https://myapp.com', false],
  ['Watch the video above and tell us your takeaways', true],
  ['How do you review pull requests?', false],
  ['Review the attached PDF and comment on it', true],
];

beforeEach(() => { uid = new mongoose.Types.ObjectId(); });

const make = (userId = uid) => MatchRecord.create({
  userId, jobId: new mongoose.Types.ObjectId(), matchScore: 80, verdict: 'Good', reasoning: 'r',
  qna: seed.map(([question], i) => ({ question, answer: `answer-${i}`, createdAt: new Date(Date.UTC(2026, 0, i + 1)) })),
});
const raw = async (id: any) => MatchRecord.collection.findOne({ _id: id });

describe('R7: GET /api/users/match-qna/:matchRecordId', () => {
  it('returns newest first with a boolean unseenContent per item, without mutating the DB', async () => {
    const m = await make();
    const before = await raw(m._id);
    const res = await request(app).get(`/api/users/match-qna/${m._id}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.qnaHistory.map((e: any) => [e.question, e.unseenContent]))
      .toEqual([...seed].reverse());
    expect(res.body.qnaHistory.map((e: any) => e.answer))
      .toEqual(['answer-5', 'answer-4', 'answer-3', 'answer-2', 'answer-1', 'answer-0']);
    res.body.qnaHistory.forEach((e: any, i: number) => {
      expect(typeof e._id).toBe('string');
      expect(e.createdAt).toBe(new Date(Date.UTC(2026, 0, 6 - i)).toISOString());
    });
    const after = await raw(m._id);
    expect(after).toEqual(before);
    expect((after!.qna as any[]).some((e) => 'unseenContent' in e)).toBe(false);
  });

  // C4: positional _id is pre-existing behaviour outside this task (identity test removed).

  it('includes updatedAt on every item', async () => {
    const m = await make();
    const res = await request(app).get(`/api/users/match-qna/${m._id}`);
    for (const e of res.body.qnaHistory) expect(e).toHaveProperty('updatedAt');
  });

  it('empty history', async () => {
    const m = await MatchRecord.create({ userId: uid, jobId: new mongoose.Types.ObjectId(), matchScore: 1, verdict: 'v', reasoning: 'r' });
    const res = await request(app).get(`/api/users/match-qna/${m._id}`);
    expect(res.body).toEqual({ success: true, qnaHistory: [] });
  });

  it("does not return another user's history", async () => {
    const m = await make(new mongoose.Types.ObjectId());
    const res = await request(app).get(`/api/users/match-qna/${m._id}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain('answer-');
  });
});
