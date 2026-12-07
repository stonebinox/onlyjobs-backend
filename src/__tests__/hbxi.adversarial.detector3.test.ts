import { detectUnseenContent } from '../utils/detectUnseenContent';

const flags = (q: string) => expect(detectUnseenContent(q)).not.toBeNull();
const clean = (q: string) => expect(detectUnseenContent(q)).toBeNull();

const NEW_NOUNS = ['essay', 'homepage', 'handbook', 'case study', 'report', 'whitepaper', 'presentation',
  'portfolio piece', 'repo', 'repository', 'notebook'];

describe('C1: what did/do you think (of|about) (our|the|this) <content noun>', () => {
  it.each([...NEW_NOUNS, 'video', 'article', 'website'])('flags every tense/preposition/determiner for %j', (n) => {
    for (const tense of ['did', 'do'])
      for (const prep of ['of', 'about'])
        for (const det of ['our', 'the', 'this']) flags(`What ${tense} you think ${prep} ${det} ${n}?`);
  });
  it.each(NEW_NOUNS)('new content noun works with a directive: "Review our %s."', (n) => flags(`Review our ${n}.`));
  it.each(['What do you think of our video?', 'WHAT DO YOU THINK OF OUR VIDEO?'])('flags %j', flags);

  it.each([
    'What did you think of the launch?',
    'What do you think of our mission?',
    'What do you think about this role?',
    'What did you think of the interview process?',
    'What do you think about the future of AI?',
    'What do you think about our company culture?',
    'What do you think about a four-day week?',
    'What do you think makes a good report?',
    'What do you think of your last presentation?',
    'What did you think about the offsite?',
    'What do you think of this approach to testing?',
    'What do you think about the reporting structure?',
    'What do you think of our reputation?',
  ])('does not flag %j', clean);
});

describe('C2: "complete" only with a URL', () => {
  it.each([
    'Complete the assignment at https://hirevue.com/abc',
    'Please complete the test at www.acme.com/test',
    'Complete the assignment at hirevue.com/abc',
  ])('flags %j', flags);
  it.each([
    'Please complete the sentence below: I am happiest when...',
    'Please complete the form above.',
    'Complete the sentence: my ideal team is...',
    'Complete the assignment.',
    'Please complete the form below.',
    'Can you complete a take-home assignment?',
    'Complete this thought: great software is...',
  ])('does not flag %j', clean);
});

const NEW_LEADS = ['Before applying,', 'Also,', 'Now', 'Next,', 'Please carefully', 'Carefully', 'You will need to',
  'We want you to', 'I would like you to', "I'd like you to", 'I’d like you to'];

describe('C3: new lead-ins', () => {
  it.each(NEW_LEADS)('%j + "watch the video" flags', (l) => flags(`${l} watch the video.`));
  it.each(NEW_LEADS)('%j works mid-question', (l) => flags(`We are hiring. ${l} read our handbook. Then answer.`));
  it.each([
    'Also, do you read the documentation before coding?',
    'Next, where do you see this product going?',
    'Now that you know the role, why are you interested?',
    'Before applying, did you use our product?',
    'We want you to feel at home. Why us?',
    'I would like you to describe how you review a design doc.',
    'How carefully do you read a brief?',
  ])('does not flag %j', clean);
});

describe('C3: check', () => {
  it.each([
    'Check our website.',
    'Please check this video and reply.',
    'Check the deck before answering.',
    'Check our repo.',
    'Please check https://a.io/x',
    'Check www.acme.com before replying.',
  ])('flags %j', flags);
  it.each([
    'Please check the box below.',
    'Please check the box.',
    'Check all that apply below.',
    'Check one of the options above.',
    'Please check your answers above.',
    'Check below if you agree.',
    'Check my website for samples?',
    'Do you run a background check on https://x.io/policy?',
    'Are you OK with a background check? Policy: https://x.io/policy',
    'Will you pass a reference check (https://x.io/policy)?',
    'We do a credit check, details at https://x.io/policy. Is that OK?',
    'Is a check required? https://x.io/policy',
    'Our payments page is https://a.io/checkout. Why do you want to work on payments?',
    'How do you check the site is healthy?',
  ])('does not flag %j', clean);
});

describe('C3: browse and download', () => {
  it.each([
    'Browse our website and share your thoughts.',
    'Please browse the repository.',
    'Download the PDF and reply.',
    'Download our whitepaper.',
    'Please browse https://a.io/x',
    'Download https://a.io/f.pdf',
    'Please browse acme.io',
  ])('flags %j', flags);
  it.each([
    'Which browser did you test https://myapp.com on?',
    'My app https://myapp.com has 10k downloads. Is that relevant?',
    'How often do you download a report?',
    'Did you browse our website before applying?',
    'Describe how you would build a file download feature.',
    'Download speeds matter to us. How would you improve them?',
  ])('does not flag %j', clean);
});

describe('C3: always-flag phrases', () => {
  it.each([
    'Please find attached the brief. What would you do?',
    'Please find attached our proposal.',
    ...['screenshot', 'image', 'video', 'attachment', 'document', 'recording', 'file']
      .map((n) => `Looking at the ${n}, what would you change?`),
    ...['reading', 'watching', 'listening to', 'reviewing'].flatMap((v) =>
      ['our', 'the', 'this'].map((d) => `After ${v} ${d} case study, what would you do?`)),
    ...NEW_NOUNS.map((n) => `After reviewing our ${n}, what would you change?`),
    'Why us, after watching our video?',
  ])('flags %j', flags);
  it.each([
    'Looking at the next five years, where do you want to be?',
    'Looking at the role, what excites you?',
    'After reading the job description, why do you want this role?',
    'After reviewing your own code, what do you usually change?',
    'What do you do after watching a production incident unfold?',
    'Please find a time that suits you.',
  ])('does not flag %j', clean);
});

const filler = (n: number) => 'lorem ipsum dolor sit amet '.repeat(40).slice(0, n - 1).trimEnd().padEnd(n - 1, 'a') + '.';
const TEXT_LIKE = ['scenario', 'article', 'document', 'essay', 'handbook', 'case study', 'report', 'whitepaper', 'portfolio piece'];

describe('C5: pasted text stands in for text-like content only', () => {
  it.each(TEXT_LIKE)('"%s": pasted below/above is not flagged', (n) => {
    clean(`Read the ${n} below.\n${filler(300)}`);
    clean(`${filler(300)}\nRead the ${n} above.`);
  });
  it.each(TEXT_LIKE.filter((n) => n !== 'scenario'))('"%s": nothing or too little pasted is flagged', (n) => {
    flags(`Read the ${n} below.`);
    flags(`Read the ${n} below.\n${filler(149)}`);
  });
  it.each(['homepage', 'repo', 'repository', 'presentation', 'notebook', 'video', 'recording', 'screenshot', 'image', 'link', 'website'])(
    '"%s" stays flagged despite pasted text', (n) => {
      flags(`Review the ${n} below.\n${filler(300)}`);
      flags(`${filler(300)}\nReview the ${n} above.`);
    });
  it.each([
    'After reading the case study below, what would you do?',
    'What do you think of the article below?',
    'Looking at the document below, what would you change?',
  ])('other triggers with the text pasted are not flagged: %j', (q) => clean(`${q}\n${filler(300)}`));
});
