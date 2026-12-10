// y0hq review fixes: reasoning_effort gating, owner-alert limiter after a failed send,
// and extraction of small PDFs that Node reads into its shared Buffer pool.
const mockCreate = jest.fn();
const mockAlert = jest.fn();

jest.mock('openai', () => ({
  ...jest.requireActual('openai'),
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } })),
}));
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn() } })) }));
jest.mock('posthog-node', () => ({ PostHog: jest.fn(() => ({ capture: jest.fn(), shutdown: jest.fn() })) }));
jest.mock('../services/emailService', () => ({
  ...jest.requireActual('../services/emailService'),
  sendAdminCvUploadFailureEmail: (...a: unknown[]) => mockAlert(...a),
}));

process.env.JWT_SECRET = 'test';
process.env.OPENAI_API_KEY = 'test-key';

import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { APIConnectionTimeoutError } from 'openai';
import app from '../app';
import User from '../models/User';
import { generateToken } from '../utils/generateToken';
import { parseUserCV } from '../services/userService';

const makeSmallPdf = (): Buffer => {
  const line = '(Jane Doe senior TypeScript engineer with Node and MongoDB experience) Tj T*';
  const content = `BT /F1 10 Tf 40 750 Td 12 TL ${Array(8).fill(line).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
};

const PDF = makeSmallPdf();
const pdfPath = path.join(os.tmpdir(), `y0hq-fix1-${process.pid}.pdf`);
const parsedReply = {
  choices: [{ message: { content: JSON.stringify({ resume: { skills: ['TypeScript'], experience: ['Acme'] } }) } }],
};
const originalModel = process.env.CV_PARSER_MODEL;

beforeAll(() => fs.writeFileSync(pdfPath, PDF));
afterAll(() => {
  fs.unlinkSync(pdfPath);
  if (originalModel === undefined) delete process.env.CV_PARSER_MODEL;
  else process.env.CV_PARSER_MODEL = originalModel;
});
beforeEach(() => {
  delete process.env.CV_PARSER_MODEL;
  mockCreate.mockReset();
  mockAlert.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('parses a small PDF read as a pooled Buffer slice, 20 times in a row', async () => {
  expect(PDF.length).toBeGreaterThan(1000);
  expect(PDF.length).toBeLessThan(2048);
  mockCreate.mockResolvedValue(parsedReply);
  const realRead = fs.readFileSync;
  const offsets: number[] = [];
  // Guarantee a non-zero byteOffset rather than depending on the pool's current position
  jest.spyOn(fs, 'readFileSync').mockImplementation(((file: any, options?: any) => {
    if (file !== pdfPath) return realRead(file, options);
    let slice: Buffer;
    do {
      Buffer.allocUnsafe(8);
      slice = Buffer.allocUnsafe(PDF.length);
    } while (slice.byteOffset === 0);
    PDF.copy(slice);
    offsets.push(slice.byteOffset);
    return slice;
  }) as typeof fs.readFileSync);

  for (let i = 0; i < 20; i++) {
    await expect(parseUserCV(pdfPath)).resolves.toMatchObject({ resume: { experience: ['Acme'] } });
  }
  expect(offsets).toHaveLength(20);
  expect(offsets.every((o) => o > 0)).toBe(true);
});

it('keeps the extraction error as the cause of "unreadable"', async () => {
  const broken = `${pdfPath}.broken`;
  fs.writeFileSync(broken, '%PDF-1.4 not really a pdf');
  try {
    await expect(parseUserCV(broken)).rejects.toMatchObject({ code: 'unreadable', cause: expect.anything() });
  } finally {
    fs.unlinkSync(broken);
  }
});

it.each([
  ['gpt-5', true],
  ['gpt-5-nano', true],
  ['gpt-5-mini-2025-08-07', true],
  ['o3-mini', false],
  ['o1', false],
  ['gpt-5.1', false],
  ['gpt-5.1-mini', false],
  ['gpt-5-pro', false],
])('CV_PARSER_MODEL=%s sends reasoning_effort minimal: %s', async (model, minimal) => {
  process.env.CV_PARSER_MODEL = model;
  mockCreate.mockResolvedValue(parsedReply);
  await parseUserCV(pdfPath);
  const body = mockCreate.mock.calls[0][0];
  expect(body.model).toBe(model);
  if (minimal) expect(body.reasoning_effort).toBe('minimal');
  else expect(body).not.toHaveProperty('reasoning_effort');
});

it.each([
  ['resolves false', () => Promise.resolve(false)],
  ['rejects', () => Promise.reject(new Error('resend down'))],
  ['throws synchronously', () => { throw new Error('sync boom'); }],
])('alerts again after a send that %s, then limits once one succeeds', async (_name, failedSend) => {
  const user = await User.create({ email: 'alert@example.test', password: 'x', name: 'Alert User' });
  const token = generateToken(user.id);
  mockCreate.mockRejectedValue(new APIConnectionTimeoutError());
  mockAlert.mockImplementationOnce(failedSend).mockResolvedValue(true);
  const upload = () =>
    request(app)
      .post('/api/users/cv')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', PDF, { filename: 'cv.pdf', contentType: 'application/pdf' });

  expect((await upload()).status).toBe(503);
  expect((await upload()).status).toBe(503);
  expect(mockAlert).toHaveBeenCalledTimes(2);
  expect((await upload()).status).toBe(503);
  expect(mockAlert).toHaveBeenCalledTimes(2);
});
