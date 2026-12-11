process.env.JWT_SECRET = 'test-jwt-secret';

jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockReturnValue({}),
}));

jest.mock('bcrypt', () => ({
  hash: (_password: string, _saltRounds: number) =>
    Promise.resolve(`hashed_${_password}`),
  compare: (password: string, hash: string) =>
    Promise.resolve(hash === `hashed_${password}`),
}));

jest.mock('../services/emailService', () => ({
  sendInitialVerificationEmail: jest.fn().mockResolvedValue(true),
  sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
  sendEmailChangeVerificationEmail: jest.fn().mockResolvedValue(true),
  sendMatchingEnabledEmail: jest.fn().mockResolvedValue(true),
  sendMatchingDisabledEmail: jest.fn().mockResolvedValue(true),
  sendAdminUserVerifiedEmail: jest.fn().mockResolvedValue(true),
  sendAdminCvUploadFailureEmail: jest.fn().mockResolvedValue(true),
}));

import http from 'http';
import request from 'supertest';
import express from 'express';
import userRoutes from '../routes/userRoutes';
import User from '../models/User';
import { generateToken } from '../utils/generateToken';

const testApp = express();
testApp.use(express.json());
testApp.use('/api/users', userRoutes);
testApp.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = res.statusCode !== 200 ? res.statusCode : 500;
  res.status(status).json({ error: err.message });
});


// One persistent server per file: supertest's request(app) opens a fresh ephemeral
// port per request, and a recycled port can be answered by another process.
let server: http.Server;
beforeAll(async () => {
  server = http.createServer(testApp).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const createUserAndToken = async (overrides: Record<string, any> = {}) => {
  const user = await User.create({
    email: 'test@example.com',
    password: 'hashed_password123',
    ...overrides,
  });
  const token = generateToken(user.id);
  return { user, token };
};

describe('GET /api/users/profile skippedQuestionsCount', () => {
  it('counts only skipped qna rows, separately from answered', async () => {
    const { token } = await createUserAndToken({
      qna: [
        { questionId: 'a', answer: 'yes', skipped: false },
        { questionId: 'b', answer: '', skipped: true },
        { questionId: 'c', answer: '', skipped: true },
        { questionId: 'd', answer: 'ok', skipped: false },
        { questionId: 'e', answer: '', skipped: true },
      ],
    });
    const res = await request(server)
      .get('/api/users/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.user.answeredQuestionsCount).toBe(2);
    expect(res.body.user.skippedQuestionsCount).toBe(3);
  });

  it('is 0 when there are no skipped rows or no qna', async () => {
    const { token } = await createUserAndToken({
      qna: [{ questionId: 'a', answer: 'yes', skipped: false }],
    });
    const res = await request(server)
      .get('/api/users/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(res.body.user.skippedQuestionsCount).toBe(0);
  });
});
