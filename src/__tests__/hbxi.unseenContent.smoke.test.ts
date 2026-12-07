jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const MockConstructor = jest.fn().mockReturnValue({
    chat: { completions: { create: mockCreate } },
  });
  (MockConstructor as any).__mockCreate = mockCreate;
  return { __esModule: true, default: MockConstructor };
});

jest.mock('../middleware/authMiddleware', () => ({
  protect: (_req: any, _res: any, next: any) => next(),
}));

import OpenAI from 'openai';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import User from '../models/User';
import MatchRecord from '../models/MatchRecord';
import userRoutes from '../routes/userRoutes';
import { detectUnseenContent, isUnseenContentReply } from '../utils/detectUnseenContent';

describe('hbxi smoke', () => {
  it.each([
    'please visit xyz.com/some-slug and tell us what you think',
    'Click here and tell us what you noticed: https://a.io/x',
    'Summarize this article: https://a.io/x',
    'Please visit our website and tell us what you think',
    'Complete the assignment at https://hirevue.com/abc',
    '[read this](https://a.io/x) and share your thoughts',
    'Watch the video above and tell us your takeaways',
    'Review the attached PDF and comment on it',
    'Go to www.acme.com/careers/values. Which value resonates?',
  ])('flags: %s', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });

  it.each([
    'Describe a website you built',
    'Our site is acme.com. Why do you want to work here?',
    'What is your experience with React?',
    'I built https://example.com/app and scaled it to 10k users. How did you do that?',
    "What's your LinkedIn URL?",
    'Why do you want to join Acme?',
  ])('does not flag: %s', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });

  it.each([
    'Open the link below and tell us what you think',
    'Click the link below',
    'Summarize the article below',
    "Go to our website and tell us what you'd improve",
    'Please explore our website and share your thoughts',
    'Take a look at our product and give feedback',
    'What did you think of our video?',
    'Watch our 2 minute intro video and tell us what resonated',
    'Read our recently published engineering blog and share your takeaways',
    'See attachment and respond',
    'Based on the screenshot, what is the bug?',
    'See the attached spreadsheet and comment on it',
    'Listen to our founder and tell us what resonated.',
    'Please visit acme.careers/jobs and tell us what you think',
    '...tell us what you think of https://a.io/x',
  ])('flags (round 1): %s', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });

  it.each([
    'Tell us about your experience with Socket.io/WebSockets.',
    'Tell us about your work on https://myapp.com',
    'What are your thoughts on Node.js/Express?',
    'How would you review the design doc of a teammate?',
    'How do you review pull requests?',
    "Describe how you'd look at the site metrics after a launch",
    'Describe a time you had to read and review a document.',
  ])('does not flag (round 1): %s', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });

  const pasted =
    'Our checkout service started timing out at 2am after a deploy. Error rates reached 30 percent, ' +
    'the on-call engineer is unreachable, and a large customer launch begins at 9am the same morning.';

  it.each([
    'Read the scenario below. What would you do?',
    'Please read our blog.',
    'Kindly watch the video.',
    'First, review the deck.',
    'Then visit our website.',
    'Your task: read the article.',
    'Sign up and explore our product.',
    'See this page and respond.',
    'Can you see attached and reply?',
    `Watch the video below. ${pasted}`,
  ])('flags (round 2): %s', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });

  it.each([
    'Are you able to go to the client site twice a week?',
    'Why do you want to see our product succeed?',
    'Do you see yourself in this post in two years?',
    'How would you review the design doc of a teammate?',
    'Do you research and review the product before a sale?',
    'See our product succeed with your help - why does that appeal?',
    `Read the scenario below. What would you do? ${pasted}`,
    `Read the scenario below.\n${pasted}`,
    `Summarize the article below:\n${pasted}`,
  ])('does not flag (round 2): %s', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });

  it.each([
    'Before answering, read our blog post.',
    'Before you answer, read our blog post.',
    'Please take a moment to read our blog.',
    'Take a few minutes to explore our website.',
    'Can you read our blog and share your thoughts?',
    'Could you please watch the video?',
    'Will you review the deck?',
    "We'd like you to watch the video.",
    'We’d like you to watch the video.',
    'We would like you to watch the video.',
    'We ask that you read the article.',
    "You'll need to open the spreadsheet.",
    'Please visit acme.careers/jobs and tell us what you think',
    'What do you think of acme.com?',
    `${pasted} Watch the video above.`,
    `Summarize the article above. ${pasted}`,
  ])('flags (round 3): %s', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });

  it.each([
    'Would you review pull requests daily?',
    'Can you see yourself here in 2 years?',
    'Are you happy to go to Booking.com offices weekly?',
    'Are you able to review code at github.com/acme weekly?',
    `${pasted} Summarize the article above.`,
    `${pasted} Read the scenario above. What would you do?`,
  ])('does not flag (round 3): %s', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });

  it('keeps balanced parentheses and drops wrapping ones', () => {
    expect(detectUnseenContent('Read https://en.wikipedia.org/wiki/Foo_(bar).')?.reference).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)'
    );
    expect(detectUnseenContent('Read (https://a.io/x).')?.reference).toBe('https://a.io/x');
  });

  it('matches only a whole-reply sentinel', () => {
    expect(isUnseenContentReply(' **UNSEEN_CONTENT**. ')).toBe(true);
    expect(isUnseenContentReply('The code is UNSEEN_CONTENT.')).toBe(false);
  });
});

describe('hbxi smoke: POST /create-answer', () => {
  it('returns UNSEEN_CONTENT without calling OpenAI', async () => {
    const user = await User.create({ name: 'T', email: 'hbxi@example.com', password: 'x' });
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: String(user._id) };
      next();
    });
    app.use('/api/users', userRoutes);

    const res = await request(app)
      .post('/api/users/create-answer')
      .send({ question: 'Summarize this article: https://a.io/x', customInstructions: 'keep it casual' });

    expect(res.body).toMatchObject({ success: false, code: 'UNSEEN_CONTENT', reference: 'https://a.io/x' });
    expect((OpenAI as any).__mockCreate).not.toHaveBeenCalled();
  });
});

describe('hbxi smoke: GET /match-qna', () => {
  it('marks only questions about unseen content', async () => {
    const userId = new mongoose.Types.ObjectId();
    const match = await MatchRecord.collection.insertOne({
      userId,
      jobId: new mongoose.Types.ObjectId(),
      qna: [
        { question: 'Summarize this article: https://a.io/x', answer: 'a', createdAt: new Date(2) },
        { question: 'Why us?', answer: 'b', createdAt: new Date(1) },
      ],
    });
    const app = express();
    app.use((req: any, _res, next) => {
      req.user = { id: String(userId) };
      next();
    });
    app.use('/api/users', userRoutes);

    const res = await request(app).get(`/api/users/match-qna/${match.insertedId}`);

    expect(res.body.qnaHistory.map((i: any) => i.unseenContent)).toEqual([true, false]);
  });
});
