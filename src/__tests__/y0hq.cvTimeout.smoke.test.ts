// Smoke tests for y0hq: real SDK timeout is retried; CV parser request shape.
process.env.OPENAI_API_KEY = 'test-key';

const mockCreate = jest.fn();
jest.mock('openai', () => ({
  ...jest.requireActual('openai'),
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } })),
}));

jest.mock('pdf-parse', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue({ text: 'x'.repeat(300) }),
}));

import os from 'os';
import path from 'path';
import fs from 'fs';
import { APIConnectionTimeoutError } from 'openai';
import { parseUserCV } from '../services/userService';

const tmpPath = path.join(os.tmpdir(), `y0hq-smoke-${process.pid}.pdf`);
const ENV_KEYS = ['GPT_MODEL', 'CV_PARSER_MODEL', 'CV_PARSER_TIMEOUT_MS'];
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);

beforeAll(() => {
  fs.writeFileSync(tmpPath, Buffer.from('%PDF-1.4 fake'));
  process.env.GPT_MODEL = 'some-other-model';
  delete process.env.CV_PARSER_MODEL;
  delete process.env.CV_PARSER_TIMEOUT_MS;
});
afterAll(() => {
  if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it('retries a real SDK timeout once and sends the CV parser request', async () => {
  const timeout = new APIConnectionTimeoutError();
  expect(timeout.name).toBe('Error');
  mockCreate.mockRejectedValueOnce(timeout).mockResolvedValueOnce({
    choices: [{ message: { content: JSON.stringify({ resume: { skills: ['TypeScript'], experience: ['Acme'] } }) } }],
  });

  await expect(parseUserCV(tmpPath)).resolves.toMatchObject({ resume: { experience: ['Acme'] } });

  expect(mockCreate).toHaveBeenCalledTimes(2);
  const [body, options] = mockCreate.mock.calls[1];
  expect(body).toMatchObject({
    model: 'gpt-5-mini',
    reasoning_effort: 'minimal',
    response_format: { type: 'json_object' },
  });
  expect(options).toEqual({ timeout: 40000 });
});
