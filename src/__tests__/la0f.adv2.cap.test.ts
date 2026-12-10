// Adversarial: size cap on load_user_history + retrieval of omitted items (onlyjobs-la0f).
// The env is set before the service is required, in case it is read at module load.
const CAP = 2500;
process.env.CHAT_HISTORY_CAP_CHARS = String(CAP);

jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const C = jest.fn().mockReturnValue({ chat: { completions: { create: mockCreate } } });
  (C as any).__mockCreate = mockCreate;
  return { __esModule: true, default: C };
});

import OpenAI from 'openai';
import User from '../models/User';

const { processMessage } = require('../services/chatService');
const mockCreate: jest.Mock = (OpenAI as any).__mockCreate;

const SECTIONS = ['experience', 'projects', 'qna', 'certifications', 'achievements', 'volunteerExperience', 'interests'];
const PER = 4;
// Head and tail markers make truncation detectable.
const item = (tag: string, s: string, i: number) =>
  `${tag}HEAD_${s}_${i} ` + 'lorem ipsum '.repeat(50) + ` ${tag}TAIL_${s}_${i}`;
const list = (tag: string, s: string) => Array.from({ length: PER }, (_, i) => item(tag, s, i));

let n = 0;
function makeUser(tag: string) {
  const resume: any = {};
  for (const s of SECTIONS) if (s !== 'qna') resume[s] = list(tag, s);
  // A skipped and an empty answer sit BEFORE real ones, so a raw-array index would drift.
  const qna = [
    { questionId: 'why-hire-you', answer: 'SKIPPED_SECRET', skipped: true },
    { questionId: 'fun-activities', answer: '' },
    ...list(tag, 'qna').map((answer, i) => ({ questionId: `custom-question-${i}`, answer })),
  ];
  return User.create({ name: tag, email: `${tag}${++n}@example.com`, password: 'x', resume, qna });
}

const plain = (content: string) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const toolCalls = (calls: { id: string; name: string; args?: any }[]) => ({
  choices: [{
    message: {
      role: 'assistant', content: null,
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    },
    finish_reason: 'tool_calls',
  }],
});

let requests: any[] = [];
let respond: ((body: any, i: number) => any)[] = [];
beforeEach(() => {
  requests = [];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (body: any) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    const f = respond[requests.length - 1];
    return f ? f(requests[requests.length - 1], requests.length - 1) : plain('done');
  });
});

function historyContent(req: any): string {
  const call = req.messages.flatMap((m: any) => m.tool_calls ?? []).find((t: any) => t.function.name === 'load_user_history');
  return req.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === call.id).content;
}

/** Any {section, index} pairs anywhere in the payload (the omitted-item lists). */
function refs(node: any, out: { section: string; index: number }[] = [], key = ''): { section: string; index: number }[] {
  if (Array.isArray(node)) node.forEach((x) => refs(x, out, key));
  else if (node && typeof node === 'object') {
    const section = node.section ?? (SECTIONS.includes(key) ? key : undefined);
    if (typeof node.index === 'number' && SECTIONS.includes(section)) out.push({ section, index: node.index });
    Object.entries(node).forEach(([k, v]) => refs(v, out, k));
  }
  return out;
}

const fullyPresent = (text: string, s: string, i: number) =>
  text.includes(`AHEAD_${s}_${i} `) && text.includes(`ATAIL_${s}_${i}`);
const allKeys = SECTIONS.flatMap((s) => Array.from({ length: PER }, (_, i) => [s, i] as const));

describe.each([
  ['forced tool honoured', () => toolCalls([{ id: 'h', name: 'load_user_history' }])],
  ['synthetic fallback', () => plain('ignored')],
])('capped history (%s)', (_label, first) => {
  it('omits items over the cap and lists them so get_history_item returns each full text', async () => {
    await makeUser('B');
    const a = await makeUser('A');
    let listed: { section: string; index: number }[] = [];
    let payload = '';
    respond = [
      first,
      (req) => {
        payload = historyContent(req);
        listed = refs(JSON.parse(payload));
        return listed.length
          ? toolCalls(listed.map((r, k) => ({ id: `g${k}`, name: 'get_history_item', args: r })))
          : plain('nothing listed');
      },
    ];
    await processMessage(String(a._id), 'q');

    const omitted = allKeys.filter(([s, i]) => !fullyPresent(payload, s, i));
    expect(omitted.length).toBeGreaterThan(0); // the cap must actually bite
    expect(payload.length).toBeLessThan(item('A', 'experience', 0).length * allKeys.length);
    expect(listed.length).toBeGreaterThan(0);

    const results = requests[2].messages.filter((m: any) => m.role === 'tool' && /^g\d+$/.test(m.tool_call_id));
    expect(results).toHaveLength(listed.length);
    // each listed ref returns exactly one full item of its own section
    listed.forEach((r, k) => {
      const content = results.find((m: any) => m.tool_call_id === `g${k}`).content;
      const got = Array.from({ length: PER }, (_, i) => i).filter((i) => fullyPresent(content, r.section, i));
      expect({ ref: r, fullItems: got.length }).toEqual({ ref: r, fullItems: 1 });
    });
    // every omitted item is reachable through the listed refs
    const joined = results.map((m: any) => m.content).join('\n');
    const unreachable = omitted.filter(([s, i]) => !fullyPresent(joined, s, i));
    expect(unreachable).toEqual([]);
    expect(JSON.stringify(requests.map((r) => r.messages))).not.toMatch(/BHEAD_|BTAIL_|SKIPPED_SECRET/);
  });

  it('sweeping every index of every section reaches every item and never a skipped or foreign one', async () => {
    await makeUser('B');
    const a = await makeUser('A');
    const calls = SECTIONS.flatMap((section) =>
      Array.from({ length: PER + 3 }, (_, index) => ({ id: `s_${section}_${index}`, name: 'get_history_item', args: { section, index } })));
    respond = [first, () => toolCalls(calls)];
    const out = await processMessage(String(a._id), 'q');
    expect(out.reply).toBe('done');
    const joined = requests[2].messages
      .filter((m: any) => m.role === 'tool' && String(m.tool_call_id).startsWith('s_'))
      .map((m: any) => m.content).join('\n');
    expect(allKeys.filter(([s, i]) => !fullyPresent(joined, s, i))).toEqual([]);
    expect(joined).not.toMatch(/BHEAD_|BTAIL_|SKIPPED_SECRET/);
  });
});
