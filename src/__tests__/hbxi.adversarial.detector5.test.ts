import { detectUnseenContent } from '../utils/detectUnseenContent';

const flags = (q: string) => expect({ q, flagged: detectUnseenContent(q) !== null }).toEqual({ q, flagged: true });
const clean = (q: string) => expect({ q, result: detectUnseenContent(q) }).toEqual({ q, result: null });
const refOf = (q: string) => detectUnseenContent(q)?.reference.toLowerCase();
const filler = 'The warehouse team ships orders daily and tracks every delay. '.repeat(5);

describe('D1: "open to / open source / open a pull request / open role" is not the directive', () => {
  it.each([
    'Open to relocation? Details: https://acme.com/relocation',
    'Are you open to a hybrid setup at our site?',
    'Please tell us if you are open to shift work. www.acme.com/shifts',
    'Do you contribute to open source projects like https://github.com/a/b?',
    'Do you have open-source experience with our product?',
    'Open source work: which repository are you proudest of?',
    'Open-source the file or keep it private: how do you decide?',
    'When did you last open a pull request on https://github.com/a/b?',
    'Open a pull request: what goes into the description of the document?',
    'Are you applying for the open role listed at https://acme.com/jobs?',
    'We have open roles at www.acme.com/jobs. Why this team?',
    'Open role question: why do you fit this product team?',
  ])('does not flag %j', clean);

  it.each([
    'Open the link below.',
    'Open https://a.io/x',
    'Please open our website.',
    'Open the open-source repo and tell us what you think.',
    'Open to feedback? Visit our homepage.',
    'Open our tool repository.',
  ])('still flags %j', flags);
});

describe('D2: pasted text excuses only its own text-like reference', () => {
  it.each([
    ['Read the case study below and visit our homepage.', 'our homepage'],
    ['Visit our homepage and read the case study below.', 'our homepage'],
    ['Read the article below. Then watch our video.', 'our video'],
    ['Read the article below and our handbook.', 'our handbook'],
    ['Read the case study below, then review our repo.', 'our repo'],
    ['Summarize the report below and watch the video.', 'the video'],
    ['Read the document below and open https://a.io/x', 'https://a.io/x'],
    ['Watch our video and read the scenario below.', 'our video'],
  ])('%j + paste => %j', (q, ref) => expect(refOf(`${q}\n\n${filler}`)).toBe(ref));

  it.each([
    ['Visit our homepage and read the case study above.', 'our homepage'],
    ['Read the case study above and watch our video.', 'our video'],
  ])('paste above + %j => %j', (q, ref) => expect(refOf(`${filler}\n\n${q}`)).toBe(ref));

  it.each([
    'Read the case study below.',
    'Summarize the article below.',
    'Read the report below and share your thoughts.',
    'Read the scenario below. What would you do?',
  ])('pasted text satisfies %j', (q) => clean(`${q}\n\n${filler}`));
});

describe('D3: the job posting is visible', () => {
  const nouns = ['job post', 'job posting', 'job description', 'job listing', 'role description'];
  it.each(nouns)('never flags any phrasing about the %s', (n) => {
    for (const q of [
      `Read the ${n} and explain why you fit.`,
      `Please review the ${n} below.`,
      `Based on the ${n}, what would you do first?`,
      `After reading this ${n}, why are you interested?`,
      `What did you think of this ${n}?`,
      `Your thoughts on the ${n}?`,
      `Once you have read the ${n}, tell us why you fit.`,
      `Having reviewed the ${n}, what stands out?`,
      `Have a look at the ${n} and tell us what excites you.`,
      `Skim the ${n} and name one gap.`,
      `Check out the ${n} above.`,
    ]) clean(q);
  });
  it.each([
    'What do you think about this role?',
    'Your thoughts on this position?',
    'Having read about this role, why you?',
    'Review this position and tell us what excites you.',
    'Read the full job description and tell us why you fit.',
  ])('does not flag %j', clean);

  it.each([
    ['Read the job description and watch our video.', 'our video'],
    ['Having read the job description, visit our website.', 'our website'],
  ])('%j still flags %j', (q, ref) => expect(refOf(q)).toBe(ref));
});

describe('D4: content nouns used as modifiers are not references', () => {
  const phrases = [
    'site reliability practices', 'site metrics', 'site visit', 'site visits', 'client site', 'job site', 'work site',
    'office site', 'construction site', 'customer site', 'site in Berlin', 'product management approach',
    'product manager', 'product areas', 'product requirements', 'product roadmap', 'product team', 'product strategy',
    'product sense', 'product thinking', 'product design', 'product lead', 'product owner', 'report line',
    'reporting line', 'reporting structure', 'post-mortem', 'postmortem', 'file system', 'page rank', 'video call',
    'video interview', 'image processing', 'demo day',
  ];
  it.each(phrases)('does not flag directives/opinion asks on "%s"', (p) => {
    for (const q of [
      `Review our ${p}.`,
      `What do you think about the ${p}?`,
      `Your thoughts on our ${p}?`,
      `After reviewing the ${p}, what would you change?`,
      `Please explore the ${p} and share your thoughts.`,
    ]) clean(q);
  });

  it.each([
    'Watch our product video.',
    'Check out our product demo.',
    'Read our site reliability blog.',
    'Review our post-mortem document.',
    'Watch the demo day video.',
    'Read the file system article.',
    'Look at our product roadmap page.',
    'Watch the video about our product team.',
    'Visit our site and tell us what you think.',
    'Visit our site in a mobile browser and tell us what you would fix.',
    'Read the report and share your thoughts.',
    'Review our product.',
  ])('head noun still counts: %j', flags);
});

describe('D5: "would you" in a question is not an imperative lead-in', () => {
  it.each([
    'Would you open a pull request without a design doc?',
    'Would you watch the video?',
    'Would you review our website?',
    'Would you read the documentation before asking for help?',
    'We ship fast. Would you review the design document first?',
    'Would you read our blog? We love feedback.',
    'Would you click a link in an unexpected email?',
  ])('does not flag %j', clean);

  it.each([
    'Would you please watch the video?',
    'Would you kindly review our deck?',
    'Would you watch the video.',
    'We love video. Would you watch the video.',
    'Would you watch the video, please?',
    'Would you review https://a.io/pr/1?',
    'Can you read our blog and share your thoughts?',
  ])('flags %j', flags);
});

describe('D6: "check"', () => {
  it.each([
    'Check out our website.',
    'Check out acme.io/launch',
    'Check https://a.io/x',
    'Please check www.acme.com/values',
    'Check this video.',
    'Check our latest article.',
    'Check out the link below.',
    'Before applying, check the attached document.',
  ])('flags %j', flags);

  it.each([
    'Please check the box below.',
    'Will you pass a drug check? Policy: https://a.io/policy',
    'We run a background check (policy: https://a.io/policy). Do you consent?',
    'Do you consent to a credit check described at www.acme.com/credit?',
    'Is a reference check OK? Our process: https://a.io/process',
    'A background check video interview follows. Are you fine with that?',
    'Do you check your code before pushing to https://github.com/a/b?',
    'Can you check in daily with the product team?',
    'How do you check page rank?',
    'Do you run a spell check on every document?',
    'Please check your availability. Our hours: www.acme.com/hours',
    'Health check pages: how have you built them?',
  ])('does not flag %j', clean);
});

describe('D7: additional forms', () => {
  it.each([
    'Your thoughts on our video?',
    'Share your thoughts on the article.',
    'We would love your thoughts on this new demo.',
    'Your thoughts on our latest product demo?',
    'Have a look at our pricing page.',
    'Please have a look at the deck.',
    'Have a look at https://a.io/x',
    'Once you have read our handbook, tell us what stood out.',
    'Once you have watched the video, answer this.',
    'Once you have listened to this podcast, what would you ask?',
    'Once you have reviewed the document, what is missing?',
    'Once you’ve watched our video, what stood out?',
    'Having read our blog, what would you add?',
    'Having watched this video, what stood out?',
    'Having reviewed the deck, what is missing?',
    'Skim our handbook.',
    'Please skim the article and tell us what stood out.',
  ])('flags %j', flags);

  it.each([
    'Your thoughts on our culture?',
    'Your thoughts on the future of AI?',
    'Your thoughts on the product roadmap?',
    'Your thoughts on video games?',
    'Have you had a look at our product?',
    'I like to have a look at the docs first. How about you?',
    'Do you have a look at logs before the file system?',
    'Once you have read a stack trace, what next?',
    'Once you have reviewed the pull request, do you approve it?',
    'Having read widely, which book shaped you?',
    'Having reviewed the product requirements, how do you estimate?',
    'How do you skim a long document?',
    'Do you skim the documentation or read it fully?',
    'Skim milk or whole?',
  ])('does not flag %j', clean);
});

describe('D8: reference strings are clean noun phrases or URLs', () => {
  it.each([
    ['Click the link below.', 'the link'],
    ['Watch the video above and tell us your takeaways', 'the video'],
    ['Visit our homepage.', 'our homepage'],
    ['Have a look at our new pricing page.', 'our new pricing page'],
    ['Your thoughts on our latest product demo?', 'our latest product demo'],
    ['Once you have listened to this podcast, what would you ask?', 'this podcast'],
    ['Having read our engineering blog, what would you add?', 'our engineering blog'],
    ['Skim our handbook.', 'our handbook'],
    ['Check out our website.', 'our website'],
    ['What did you think of our video?', 'our video'],
    ['Based on the screenshot, what is the bug?', 'the screenshot'],
    ['After watching our video, what stood out?', 'our video'],
    ['Listen to our podcast and tell us what resonated.', 'our podcast'],
    ['Take a look at the document attached.', 'the document'],
    ['Read the case study attached and respond.', 'the case study'],
    ['Go to our website and tell us what you would improve', 'our website'],
    ['Read our recently published engineering blog and share your takeaways', 'our recently published engineering blog'],
    ['Please visit acme.careers/jobs and tell us what you think', 'acme.careers/jobs'],
    ['[read this](https://a.io/x) and share your thoughts', 'https://a.io/x'],
    ['Go to (https://a.io/x).', 'https://a.io/x'],
  ])('%j => %j', (q, ref) => expect(refOf(q)).toBe(ref));

  it.each([
    'See attachment and respond',
    'See the attached spreadsheet and comment on it',
    'See attached.',
    'Please find attached our brief. What would you change?',
    'Click below.',
    'See the details below.',
    'Read the instructions attached.',
    'Looking at the image attached, what is wrong?',
    'Take a look at what we put in the deck.',
    'Read through our blog and respond.',
    'Listen to the recording below and react to it.',
    'Review the attached.',
  ])('whatever is returned for %j is clean', (q) => {
    const ref = detectUnseenContent(q)?.reference;
    if (ref === undefined) return;
    expect(ref).not.toMatch(/^(at|to|of|on|in|for|from|with|through|about|over|into|and|or|but|then|so|what|below|above)\b/i);
    expect(ref).not.toMatch(/\b(above|below|attached)$/i);
    expect(ref).not.toMatch(/[.,;:!?]$/);
  });
});
