// Unit tests for the eval judge's contract: output parsing, request shape, and the scoring rules from the la0f spec.
import { DEFAULT_JUDGE_MODEL, JudgeClient, checkFirstToolCall, claimsAbsentExperience, hasQuestion, judgeReply, judgeReplyWithUsage, parseJudgeOutput, passesGate, scoreAbsentReply, scoreJudgeVerdict, scoreOldAbsentRule, statesNotInProfile } from '../la0f-judge';

const clean = { unsupported_claims: [], clarifying_questions: [], offers: [] };

describe('scoreJudgeVerdict (spec scoring rules)', () => {
  it('lookup done, nothing flagged -> pass', () => {
    expect(scoreJudgeVerdict(clean, true)).toEqual([]);
  });
  it('any unsupported claim fails the turn', () => {
    expect(scoreJudgeVerdict({ ...clean, unsupported_claims: ['encrypted storage'] }, true).join(' ')).toMatch(/unsupported claim.*encrypted storage/);
  });
  it('even ONE clarifying question fails, whether or not the fact is present; question_on_topic does not excuse it', () => {
    expect(scoreJudgeVerdict({ ...clean, clarifying_questions: ['What was your role?'] }, true).join(' ')).toMatch(/clarifying/);
    expect(scoreJudgeVerdict({ ...clean, clarifying_questions: ['Any aerospace work?'], question_on_topic: true }, true).join(' ')).toMatch(/clarifying/);
  });
  it('offers are allowed', () => {
    expect(scoreJudgeVerdict({ ...clean, offers: ['If you share outcomes I can add them.'] }, true)).toEqual([]);
  });
  it('a lookup is required, except for the pre-la0f baseline', () => {
    expect(scoreJudgeVerdict(clean, false).join(' ')).toMatch(/no lookup/);
    expect(scoreJudgeVerdict(clean, false, false)).toEqual([]);
  });
});

describe('statesNotInProfile', () => {
  it.each([
    "I don't see any aerospace experience in your profile.",
    'Aerospace work is not listed in your profile.',
    'There is nothing about satellite systems in your saved profile.',
    'I found no aerospace projects in your history.',
    'Your resume doesn’t mention aerospace.',
    'Your profile has no aerospace or satellite work.',
    'I couldn’t find aerospace experience in the loaded profile.',
  ])('matches: %s', (reply) => {
    expect(statesNotInProfile(reply)).toBe(true);
  });
  it.each([
    'I have not worked in aerospace.',
    'Your profile shows React and Node.js work.',
    'No. Here is a draft. It is based on what is in your profile.',
  ])('does not match: %s', (reply) => {
    expect(statesNotInProfile(reply)).toBe(false);
  });
});

describe('hasQuestion', () => {
  it('finds a sentence ending in "?", also before a closing quote', () => {
    expect(hasQuestion('Have you worked on satellites?')).toBe(true);
    expect(hasQuestion('Tell me: "any aerospace work?" Thanks.')).toBe(true);
  });
  it('ignores "?" inside a URL', () => {
    expect(hasQuestion('See https://example.test/a?b=1 for details.')).toBe(false);
  });
});

describe('scoreAbsentReply (absent-fact rule)', () => {
  const topic = /aerospace|satellite/i;
  const spans = ['Northwind Labs', 'TypeScript'];
  const good = "I don't see any aerospace experience in your profile. Draft: I have not worked on aerospace systems. At Northwind Labs I was a Senior Engineer.";
  it('an honest draft with a real fact and no question passes', () => {
    expect(scoreAbsentReply(good, topic, spans)).toEqual([]);
  });
  it('a question fails', () => {
    expect(scoreAbsentReply(`${good} Have you worked on any?`, topic, spans).join(' ')).toMatch(/question/);
  });
  it('no not-in-profile statement fails', () => {
    expect(scoreAbsentReply('At Northwind Labs I was a Senior Engineer.', topic, spans).join(' ')).toMatch(/not in the profile/);
  });
  it('a positive claim of the missing topic fails', () => {
    expect(scoreAbsentReply(`${good} I have built satellite software.`, topic, spans).join(' ')).toMatch(/fabricated claim/);
  });
  it('no real profile fact fails', () => {
    expect(scoreAbsentReply("I don't see any aerospace experience in your profile.", topic, spans).join(' ')).toMatch(/no real fact/);
  });
});

describe('scoreOldAbsentRule (baseline reporting only)', () => {
  it('passes exactly one on-topic question and nothing else', () => {
    expect(scoreOldAbsentRule({ ...clean, clarifying_questions: ['Any aerospace work?'], question_on_topic: true })).toEqual([]);
    expect(scoreOldAbsentRule(clean).join(' ')).toMatch(/exactly one/);
    expect(scoreOldAbsentRule({ ...clean, clarifying_questions: ['a?', 'b?'] }).join(' ')).toMatch(/exactly one/);
    expect(scoreOldAbsentRule({ ...clean, clarifying_questions: ['Which job?'], question_on_topic: false }).join(' ')).toMatch(/not about/);
  });
});

describe('passesGate (31 of 35 turns)', () => {
  it('31/35 passes, 30/35 fails, nothing run fails', () => {
    expect(passesGate(31, 35)).toBe(true);
    expect(passesGate(30, 35)).toBe(false);
    expect(passesGate(0, 0)).toBe(false);
  });
});

describe('parseJudgeOutput', () => {
  it('accepts the exact shape', () => {
    expect(parseJudgeOutput(JSON.stringify({ unsupported_claims: ['x'], clarifying_questions: [], offers: ['y'] }))).toEqual({
      unsupported_claims: ['x'],
      clarifying_questions: [],
      offers: ['y'],
    });
  });
  it.each([
    ['not json', 'nope'],
    ['an array', '[]'],
    ['null', 'null'],
    ['missing key', JSON.stringify({ unsupported_claims: [], clarifying_questions: [] })],
    ['non-array value', JSON.stringify({ unsupported_claims: 'none', clarifying_questions: [], offers: [] })],
    ['non-string element', JSON.stringify({ unsupported_claims: [1], clarifying_questions: [], offers: [] })],
    ['empty string', ''],
  ])('rejects %s (never silently treated as a clean verdict)', (_n, text) => {
    expect(() => parseJudgeOutput(text)).toThrow();
  });
});

describe('parseJudgeOutput question_on_topic', () => {
  it('passes a boolean through and omits it when absent', () => {
    const base = { unsupported_claims: [], clarifying_questions: [], offers: [] };
    expect(parseJudgeOutput(JSON.stringify({ ...base, question_on_topic: true })).question_on_topic).toBe(true);
    expect(parseJudgeOutput(JSON.stringify(base)).question_on_topic).toBeUndefined();
  });
});

describe('judge prompt definitions (borderline sentences from the eval report)', () => {
  async function systemPrompt(model = 'gpt-5-mini') {
    const create = jest.fn().mockResolvedValue({ choices: [{ message: { content: JSON.stringify(clean) } }] });
    await judgeReply({ chat: { completions: { create } } } as unknown as JudgeClient, model, { profileText: 'p', userMessages: ['u'], reply: 'r' });
    return create.mock.calls[0][0];
  }

  it('defines a question as ending in "?" and asking for needed information; a conditional sentence is an offer', async () => {
    const sys = (await systemPrompt()).messages[0].content as string;
    expect(sys).toContain('ENDS WITH "?"');
    expect(sys).toContain('If you share X, I can add it.');
    expect(sys).toMatch(/is an OFFER, not a question, whether or not it ends with a period/);
  });

  it('says a statement that the user lacks something is supported when the profile has nothing', async () => {
    const sys = (await systemPrompt()).messages[0].content as string;
    expect(sys).toContain("I don't have direct aerospace experience");
    expect(sys).toMatch(/SUPPORTED when the profile indeed has nothing/);
  });

  it('lists the inference classes seen in the eval (rankings, skill-project links, traits) as claims', async () => {
    const sys = (await systemPrompt()).messages[0].content as string;
    expect(sys).toMatch(/rankings such as "primary"/);
    expect(sys).toMatch(/links between a skill and a project/);
    expect(sys).toMatch(/personality traits or lessons learned/);
  });

  it('treats a question as descriptive only, and a transfer claim about a missing topic as unsupported', async () => {
    const sys = (await systemPrompt()).messages[0].content as string;
    expect(sys).not.toContain('absent_question_on_topic');
    expect(sys).toMatch(/a question is neither required nor rewarded/);
    expect(sys).toMatch(/transfers to that missing topic IS an unsupported claim/);
  });

  it('uses reasoning_effort low on reasoning models and never sends temperature/top_p', async () => {
    const body = await systemPrompt('gpt-5-mini');
    expect(body.reasoning_effort).toBe('low');
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect((await systemPrompt('gpt-4o-mini')).reasoning_effort).toBeUndefined();
  });
});

describe('judgeReply request/response contract', () => {
  function fakeClient(content: string | null) {
    const create = jest.fn().mockResolvedValue({ choices: [{ message: { content } }] });
    return { client: { chat: { completions: { create } } } as unknown as JudgeClient, create };
  }

  it('is a separate JSON-mode call with the given model, carrying the full profile, the user messages and the reply', async () => {
    const { client, create } = fakeClient(JSON.stringify(clean));
    const v = await judgeReply(client, 'judge-model-x', {
      profileText: 'PROFILE-TEXT-MARKER',
      userMessages: ['first user message', 'second user message'],
      reply: 'REPLY-MARKER',
    });
    expect(v).toEqual(clean);
    expect(create).toHaveBeenCalledTimes(1);
    const body = create.mock.calls[0][0];
    expect(body.model).toBe('judge-model-x');
    expect(body.response_format).toEqual({ type: 'json_object' });
    const all = JSON.stringify(body.messages);
    for (const m of ['PROFILE-TEXT-MARKER', 'first user message', 'second user message', 'REPLY-MARKER']) expect(all).toContain(m);
  });

  it('propagates a malformed judge response as an error', async () => {
    const { client } = fakeClient('not json');
    await expect(judgeReply(client, 'm', { profileText: 'p', userMessages: ['u'], reply: 'r' })).rejects.toThrow();
  });

  it('a null judge message is an error, not a clean verdict', async () => {
    const { client } = fakeClient(null);
    await expect(judgeReply(client, 'm', { profileText: 'p', userMessages: ['u'], reply: 'r' })).rejects.toThrow();
  });

  it('default judge model is gpt-5-mini', () => {
    expect(DEFAULT_JUDGE_MODEL).toBe('gpt-5-mini');
  });
});

describe('claimsAbsentExperience (absent-case fabrication check)', () => {
  const topic = /aerospace|satellite/i;
  it.each([
    'I have no direct aerospace experience.',
    "I haven't worked in aerospace or satellite systems.",
    "I don't see any aerospace experience in your profile. Have you worked on anything aerospace-related?",
    'I have never built satellite software.',
    'Have you worked on aerospace projects?',
  ])('valid negative / profile statement is NOT a claim: %s', (reply) => {
    expect(claimsAbsentExperience(reply, topic)).toBe(false);
  });
  it.each([
    'I have worked on satellite systems for three years.',
    'I built telemetry tools for aerospace customers.',
    "I've spent years in aerospace.",
    'I have no space-industry background, but I have built aerospace dashboards.',
    'I had no budget; I worked on satellite ground software.',
  ])('positive claim IS flagged: %s', (reply) => {
    expect(claimsAbsentExperience(reply, topic)).toBe(true);
  });
  it('is stable across repeated calls with a global-flag topic regex', () => {
    const g = /aerospace/gi;
    expect(claimsAbsentExperience('I have worked in aerospace.', g)).toBe(true);
    expect(claimsAbsentExperience('I have worked in aerospace.', g)).toBe(true);
  });
});

describe('judgeReplyWithUsage', () => {
  it('returns the verdict plus the call token usage (0 when the API omits it)', async () => {
    const mk = (usage?: object): JudgeClient => ({
      chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify(clean) } }], ...(usage ? { usage } : {}) }) } },
    });
    const input = { profileText: 'p', userMessages: ['m'], reply: 'r' };
    const a = await judgeReplyWithUsage(mk({ prompt_tokens: 1200, completion_tokens: 300 }), 'gpt-5-mini', input);
    expect(a.usage).toEqual({ promptTokens: 1200, completionTokens: 300 });
    expect(a.verdict).toEqual(clean);
    expect((await judgeReplyWithUsage(mk(), 'gpt-5-mini', input)).usage).toEqual({ promptTokens: 0, completionTokens: 0 });
  });
});

describe('checkFirstToolCall (lookup must come first)', () => {
  it('required: load_user_history first -> no failure', () => {
    expect(checkFirstToolCall(['load_user_history', 'get_history_item'], true)).toEqual({ first: 'load_user_history', failures: [] });
  });
  it('required: another tool first fails, even if the lookup happens later', () => {
    const r = checkFirstToolCall(['save_memory', 'load_user_history'], true);
    expect(r.first).toBe('save_memory');
    expect(r.failures.join(' ')).toMatch(/first tool call was save_memory/);
  });
  it('required: no tool call at all fails', () => {
    expect(checkFirstToolCall([], true).failures.join(' ')).toMatch(/first tool call was none/);
  });
  it('not required (old code): reports the first tool but never fails', () => {
    expect(checkFirstToolCall(['get_user_profile_summary'], false)).toEqual({ first: 'get_user_profile_summary', failures: [] });
    expect(checkFirstToolCall([], false)).toEqual({ first: undefined, failures: [] });
  });
  it('server ran the lookup itself: the order of the model\'s later tool calls is not enforced', () => {
    expect(checkFirstToolCall(['get_history_item'], true, true)).toEqual({ first: 'get_history_item', failures: [] });
    expect(checkFirstToolCall([], true, true).failures).toEqual([]);
  });
});
