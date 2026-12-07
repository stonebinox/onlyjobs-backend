import { detectUnseenContent, isUnseenContentReply } from '../utils/detectUnseenContent';

type Kind = 'link' | 'attachment' | 'media';

describe('plan disposition 3 table (binding)', () => {
  it.each<[string, Kind[]]>([
    ['please visit xyz.com/some-slug and tell us what you think', ['link']],
    ['Click here and tell us what you noticed: https://a.io/x', ['link']],
    ['Summarize this article: https://a.io/x', ['link']],
    ['Please visit our website and tell us what you think', ['link']],
    ['Complete the assignment at https://hirevue.com/abc', ['link']],
    ['[read this](https://a.io/x) and share your thoughts', ['link']],
    ['Watch the video above and tell us your takeaways', ['media']],
    ['Review the attached PDF and comment on it', ['attachment']],
    ['Go to www.acme.com/careers/values. Which value resonates?', ['link']],
  ])('flags %j', (q, kinds) => {
    const r = detectUnseenContent(q);
    expect(r).not.toBeNull();
    expect(kinds).toContain(r!.kind);
    expect(r!.reference.trim().length).toBeGreaterThan(0);
  });

  it.each([
    'Describe a website you built',
    'Our site is acme.com. Why do you want to work here?',
    'What is your experience with React?',
    'I built https://example.com/app and scaled it to 10k users. How did you do that?',
    "What's your LinkedIn URL?",
    'Why do you want to join Acme?',
  ])('does not flag %j', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });
});

describe('directive verbs and opinion asks with a URL (lines 27, 126)', () => {
  it.each([
    'visit', 'go to', 'read', 'review', 'check out', 'look at', 'open', 'watch', 'listen to', 'see',
    'take a look at', 'explore', 'click', 'summarize', 'complete', 'comment on',
  ])('verb %j + URL is flagged', (v) => {
    expect(detectUnseenContent(`Please ${v} https://a.io/x before replying.`)).not.toBeNull();
  });

  it.each([
    'What do you think of https://a.io/x?',
    'Your thoughts on https://a.io/x?',
    'React to https://a.io/x',
    'What is your opinion of https://a.io/x?',
    'What did you learn from https://a.io/x?',
    'Key takeaways from https://a.io/x?',
  ])('opinion ask is flagged: %j', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });
});

describe('URL forms (lines 25-26)', () => {
  it.each<[string, string]>([
    ['Please read http://a.io/x', 'a.io/x'],
    ['Please read https://a.io/x.', 'a.io/x'],
    ['Please read https://a.io/x, then reply', 'a.io/x'],
    ['Please read https://a.io/x?', 'a.io/x'],
    ['Please read https://a.io/x!', 'a.io/x'],
    ['Please read (https://a.io/x).', 'a.io/x'],
    ['Please read "https://a.io/x".', 'a.io/x'],
    ['Please read <https://a.io/x>', 'a.io/x'],
    ['https://a.io/x - please read it', 'a.io/x'],
    ['Visit www.acme.com and tell us what you think', 'www.acme.com'],
    ['Check out bit.ly/3AbCd', 'bit.ly/3AbCd'],
    ['Please watch youtu.be/dQw4w9WgXcQ', 'youtu.be/dQw4w9WgXcQ'],
    ['Please read t.co/abc123', 't.co/abc123'],
    ['PLEASE VISIT HTTPS://A.IO/X AND TELL US WHAT YOU THINK', 'A.IO/X'],
    ['Visit Xyz.Com/Some-Slug and tell us what you think', 'Xyz.Com/Some-Slug'],
    ['Please read this:\nhttps://a.io/x\n', 'a.io/x'],
  ])('flags %j and names the URL without trailing punctuation', (q, url) => {
    const r = detectUnseenContent(q);
    expect(r).not.toBeNull();
    expect(r!.kind).toBe('link');
    expect(r!.reference.toLowerCase()).toContain(url.toLowerCase());
    expect(r!.reference).not.toMatch(/[.,!?)>"\]]$/);
  });

  it('flags a markdown link with a directive outside the link', () => {
    expect(detectUnseenContent('Please read [our manifesto](https://a.io/manifesto).')).not.toBeNull();
  });

  it('is stable across repeated calls (no stateful /g regex)', () => {
    const q = 'please visit xyz.com/some-slug and tell us what you think';
    for (let i = 0; i < 5; i++) expect(detectUnseenContent(q)).not.toBeNull();
  });
});

describe('no-URL references (lines 28, 127)', () => {
  it.each([
    'Please see the attached document and respond.',
    'Based on the attached file, what would you change?',
    'Using the attached deck, propose a plan.',
    'Respond to the attached brief.',
    'In the recording below, what stood out?',
    'Describe the issue in the screenshot above.',
    'What is wrong in the image attached?',
    'React to the podcast linked.',
    'Watch the video and answer.',
    'Listen to our founder and tell us what resonated.',
    'Visit our site and tell us one improvement.',
    'Read the article and respond.',
    'Review this doc and reply.',
    'Look at our website. What would you change?',
    'Check out our blog and name a favourite.',
    'Read our latest blog post. Thoughts?',
    'Watch this recording first.',
    'Review the deck before answering.',
    'Please check out this link.',
    'Read the PDF and summarise it.',
    'Visit our careers page and pick a value.',
    'READ OUR BLOG AND TELL US WHAT YOU THINK',
  ])('flags %j', (q) => {
    expect(detectUnseenContent(q)).not.toBeNull();
  });
});

describe('false positives that would block ordinary application questions (lines 27, 30-32, 91, 128)', () => {
  it.each([
    'Do you contribute to open source projects?',
    "We're open source (https://github.com/acme/core). Why do you want to work here?",
    'Is https://jane.dev/portfolio still your current portfolio?',
    'Please share a link to your portfolio (e.g. https://yourname.com/work).',
    'Do you already use https://a.io/x in production?',
    'Have you overseen a migration similar to https://a.io/x?',
    'Tell us about your experience with Node.js/Express.',
    'Tell us about your work with Next.js/React.',
    'What do you think about ASP.NET/C# for backend work?',
    'Tell us about your experience with ASP.NET.',
    'Tell us about your CI/CD experience.',
    'Tell us about a time you had to read and understand a large codebase.',
    'How do you approach code review?',
    'What interests you about the job description?',
    'Walk us through the experience on your resume.',
  ])('does not flag %j', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });
});

// R1: "tell us" / "tell me" ALONE is not an opinion ask (supersedes the round-1 literal reading of line 27).
describe('R1: "tell us" alone is not an opinion ask', () => {
  it.each([
    'Tell us about https://a.io/x',
    'Tell us about your work on https://myapp.com',
  ])('does not flag %j', (q) => {
    expect(detectUnseenContent(q)).toBeNull();
  });
});

describe('sentinel mapper (line 151-152)', () => {
  it.each([
    'UNSEEN_CONTENT', '  UNSEEN_CONTENT \n', '"UNSEEN_CONTENT"', '"UNSEEN_CONTENT."', '"UNSEEN_CONTENT".',
    "'UNSEEN_CONTENT'", '**UNSEEN_CONTENT**', '**UNSEEN_CONTENT**.', '_UNSEEN_CONTENT_', '*UNSEEN_CONTENT*',
    '`UNSEEN_CONTENT`', '`UNSEEN_CONTENT`!', 'UNSEEN_CONTENT?', 'UNSEEN_CONTENT!',
  ])('accepts %j', (s) => {
    expect(isUnseenContentReply(s)).toBe(true);
  });

  it.each([
    '', 'UNSEEN', 'CONTENT', 'UNSEEN CONTENT', 'UNSEENCONTENT', 'unseen_content',
    'UNSEEN_CONTENT is a flag we used in our moderation pipeline.',
    'I built an UNSEEN_CONTENT filter.',
    'UNSEEN_CONTENT\n\nBut here is an answer anyway.',
    'UNSEEN_CONTENT UNSEEN_CONTENT',
    '"UNSEEN_CONTENT" was the error code I fixed.',
  ])('rejects %j', (s) => {
    expect(isUnseenContentReply(s)).toBe(false);
  });
});

describe('probe-derived cases', () => {
  it('does not flag a tech-stack question as a link (lines 25, 91, 128)', () => {
    expect(detectUnseenContent('Tell us about your experience with Socket.io/WebSockets.')).toBeNull();
  });

  it('keeps a balanced closing paren that is part of the URL (line 26)', () => {
    const r = detectUnseenContent('Please read https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(r!.reference).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
  });
});
