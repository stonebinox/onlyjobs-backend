import { detectUnseenContent } from '../utils/detectUnseenContent';

const flags = (q: string) => expect(detectUnseenContent(q)).not.toBeNull();
const clean = (q: string) => expect(detectUnseenContent(q)).toBeNull();

describe('R1: opinion asks (each with a scheme URL, no directive verb)', () => {
  it.each([
    'What do you think of https://a.io/x?',
    'What did you think about https://a.io/x?',
    'What you think of https://a.io/x matters to us.',
    'Your thoughts on https://a.io/x?',
    'Your opinion on https://a.io/x?',
    'Your take on https://a.io/x?',
    'React to https://a.io/x',
    'Comment on https://a.io/x',
    'https://a.io/x - share what you noticed',
    'What did you learn from https://a.io/x?',
    'What resonated with you on https://a.io/x?',
    'Takeaways from https://a.io/x?',
    'Impressions of https://a.io/x?',
  ])('flags %j', flags);

  it.each([
    'Tell me about https://a.io/x',
    'Tell me more about www.myapp.com',
    'Please tell us about the app you shipped at https://myapp.com',
  ])('"tell us/me" alone: does not flag %j', clean);
});

describe('R2: URL rules', () => {
  it.each([
    'How would you review https://a.io/pr/1?',
    'Would you be happy to open www.a.io/x each morning?',
    'Are you able to go to https://a.io/x?',
    'Once you have had coffee, could you maybe visit http://a.io/x',
    'Please visit acme.careers/jobs and tell us what you think',
    'Please visit acme.engineering/blog',
    'Please visit acme.photography/work',
    'Please visit acme.io',
    'First, read acme.dev/handbook',
    'Can you check out acme.technology/stack?',
    'Your thoughts on acme.careers?',
    'What do you think of ACME.CAREERS/JOBS?',
  ])('flags %j', flags);

  it.each([
    'How would you review pull requests for Booking.com?',
    'Are you happy to go to Booking.com offices weekly?',
    'Why do you want to visit Booking.com offices?',
    'Tell us about your experience with Socket.io/WebSockets.',
    'We use Next.js. How would you review a pull request?',
    'Did you read about us on acme.careers before applying?',
    'Review your answers and send them to jobs@acme.com.',
    'Is https://a.io/x your current portfolio?',
  ])('does not flag %j', clean);

  it.each<[string, string]>([
    ['Please read https://en.wikipedia.org/wiki/Foo_(bar).', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
    ['Please read (https://en.wikipedia.org/wiki/Foo_(bar)).', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
    ['Please read [this](https://en.wikipedia.org/wiki/Foo_(bar)) now', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
    ['Please read https://a.io/a_(b)/c, then reply', 'https://a.io/a_(b)/c'],
    ['Please read https://a.io/x)', 'https://a.io/x'],
  ])('keeps balanced parentheses only: %j', (q, ref) => {
    expect(detectUnseenContent(q)?.reference).toBe(ref);
  });
});

const VERBS = ['Visit', 'Go to', 'Read', 'Review', 'Check out', 'Look at', 'Take a look at', 'Open', 'Click',
  'Watch', 'Listen to', 'Explore', 'Summarize']; // C2: 'Complete' is not a directive without a URL
const NOUNS = ['link', 'site', 'website', 'page', 'video', 'doc', 'document', 'pdf', 'article', 'blog', 'post', 'deck',
  'slides', 'recording', 'podcast', 'episode', 'product', 'demo', 'attachment', 'spreadsheet', 'screenshot',
  'image', 'file', 'brief', 'assignment'];
const LEADS = ['', 'Please', 'Kindly', 'First,', 'Then', 'Can you', 'Could you', 'Would you', 'Will you',
  'Please take a moment to', 'Take a moment to', 'Take a few minutes to', "We'd like you to", 'We would like you to',
  'We ask that you', "You'll need to", 'Before answering,', 'Before you answer,',
  // typographic apostrophes, as pasted from job application forms
  'We’d like you to', 'You’ll need to'];

describe('R3: every directive verb', () => {
  it.each(VERBS)('"%s our video." is flagged', (v) => flags(`${v} our video.`));
  it.each(VERBS)('"Please %s the link below." is flagged', (v) => flags(`Please ${v.toLowerCase()} the link below.`));
});

describe('R3: every content noun', () => {
  it.each(NOUNS)('"Review our %s." is flagged', (n) => flags(`Review our ${n}.`));
});

describe('R3: every lead-in keeps imperative position', () => {
  it.each(LEADS)('lead-in %j', (lead) => flags(`${lead} ${lead ? 'watch' : 'Watch'} the video.`.trim()));
});

describe('R3: clause / sentence starts', () => {
  it.each([
    'We are a small team. Watch our intro video. Why us?',
    'Hi there!\nWatch our intro video and answer.',
    'Task: watch the video.',
    'Step one is easy; watch the video.',
    '1. Watch the video\n2. Tell us why you applied',
    '- Watch the video\n- Reply',
    '• Watch the video',
    '(Watch the video first.) Why us?',
    'Please watch the video, then open the document.',
    'Read the instructions attached.',
    'Review the details above.',
    'Listen to our CEO. What are your thoughts?',
    'See attached.',
    'See the attachment.',
    'Please see attachment.',
    'See the link.',
    'See this video.',
    'See the deck and reply.',
  ])('flags %j', flags);
});

describe('R3: always-flag phrases', () => {
  it.each([
    'What did you think of our video?',
    // C1: only content nouns flag; "the launch" moved to the negatives in detector3
    'What did you think of this essay?',
    ...['screenshot', 'image', 'video', 'attachment', 'document', 'recording', 'file']
      .map((n) => `Based on the ${n}, what would you do?`),
    'Kindly respond (see attached).',
    'For context see the attachment before replying.',
  ])('flags %j', flags);
});

describe('R4: hypotheticals and non-imperatives', () => {
  it.each([
    'Are you able to go to the client site twice a week?',
    'Why do you want to see our product succeed?',
    'Do you see yourself in this post in two years?',
    'How would you review the design doc of a teammate?',
    'How do you review pull requests?',
    "Describe how you'd look at the site metrics after a launch",
    'Would you review pull requests daily?',
    'Can you see yourself here in 2 years?',
    'Are you happy to go to Booking.com offices weekly?',
    'Tell us about your experience with Socket.io/WebSockets.',
    // adversarial variants
    'What inspired you to visit our website?',
    'Did you watch the video on our careers page?',
    'When you open a document, what do you check first?',
    'Describe a time you had to complete an assignment under pressure.',
    'Have you ever had to read a legal brief?',
    'Which podcast do you listen to?',
    'How often do you check out the product analytics page?',
    'We want people who read the docs. Do you?',
    'Do you see the product as a platform or a tool?',
    'Where do you see this product in five years?',
    'What would make you click the apply button on a job post?',
    'How comfortable are you being on site five days a week?',
    'Go to market experience: describe it.',
    'Open to relocation?',
    'Open source contributions: list any.',
    'Complete honesty: what is your biggest weakness?',
    'Review process: how do you give feedback?',
    'Please list your skills below.',
    'Please describe your experience with video editing.',
  ])('does not flag %j', clean);
});

// 'lorem ipsum ' filler with an exact length and no leading/trailing space or trigger words
const filler = (n: number) => 'lorem ipsum dolor sit amet '.repeat(40).slice(0, n - 1).trimEnd().padEnd(n - 1, 'a') + '.';

describe('R5: pasted content', () => {
  it('helper sanity', () => {
    expect(filler(150)).toHaveLength(150);
    expect(filler(149)).toHaveLength(149);
  });

  it.each(['scenario', 'article', 'document', 'text'])('"Read the %s below." with 150 chars pasted: not flagged', (n) => {
    clean(`Read the ${n} below.\n${filler(150)}`);
  });
  it.each(['scenario', 'article', 'document', 'text'])('"Read the %s above." with 150 chars before: not flagged', (n) => {
    clean(`${filler(150)}\nRead the ${n} above.`);
  });
  it('149 chars after "below" is still flagged', () => flags(`Read the scenario below.\n${filler(149)}`));
  it('149 chars before "above" is still flagged', () => flags(`${filler(149)}\nRead the article above.`));
  it('"below" is not satisfied by text BEFORE the sentence', () => flags(`${filler(300)}\nRead the scenario below.`));
  it('"above" is not satisfied by text AFTER the sentence', () => flags(`Read the article above.\n${filler(300)}`));
  it('nothing pasted: flagged', () => flags('Read the scenario below. What would you do?'));
  it('whitespace padding is not pasted content', () => flags(`Read the scenario below.${' \n'.repeat(200)}`));
  it('"Summarize the article below" with the article pasted: not flagged', () => {
    clean(`Summarize the article below.\n\n${filler(400)}`);
  });
  it.each([
    'Watch the video below.',
    'Click the link below.',
    'Open the page below.',
    'Listen to the recording below and share your thoughts.',
    'Review the screenshot below.',
  ])('non-text content stays flagged with pasted text: %j', (s) => flags(`${s}\n${filler(300)}`));
  it('a URL directive is not excused by pasted text', () => {
    flags(`Read the article below. https://a.io/x\n${filler(300)}`);
  });
  it('an attached document is not excused by text pasted after "below"', () => {
    flags(`Watch the video below. Read the scenario below.\n${filler(300)}`);
  });
});

describe('R6: must-flag examples', () => {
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
    'Before answering, read our blog post.',
    'Please take a moment to read our blog.',
    'Can you read our blog and share your thoughts?',
    "We'd like you to watch the video.",
    'Read the scenario below. What would you do?',
  ])('flags %j', (q) => {
    const r = detectUnseenContent(q);
    expect(r).not.toBeNull();
    expect(['link', 'attachment', 'media']).toContain(r!.kind);
    expect(r!.reference.trim().length).toBeGreaterThan(0);
    expect(r!.reference).not.toMatch(/[–—]/);
  });
});

describe('robustness', () => {
  it('long adversarial input completes quickly (no catastrophic backtracking)', () => {
    const start = Date.now();
    for (const q of ['a.'.repeat(20000), 'please '.repeat(5000), 'read '.repeat(5000), 'https://a.io/' + '('.repeat(20000), ' '.repeat(50000) + 'x']) {
      detectUnseenContent(q);
    }
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
