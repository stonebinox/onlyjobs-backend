import { detectUnseenContent } from '../utils/detectUnseenContent';

const got = (q: string) => {
  const r = detectUnseenContent(q);
  return { q, kind: r?.kind, reference: r?.reference.toLowerCase() };
};
const media = (q: string, reference: string) => expect(got(q)).toEqual({ q, kind: 'media', reference });
const clean = (q: string) => expect({ q, result: detectUnseenContent(q) }).toEqual({ q, result: null });

it('review case', () => {
  expect(detectUnseenContent('Please listen to this audio and summarize it')).toEqual({ kind: 'media', reference: 'this audio' });
});

const nouns = [
  'audio', 'audio clip', 'clip', 'voice note', 'voice memo', 'voicemail',
  'webinar', 'livestream', 'talk', 'interview recording',
];
const templates: Array<[string, (r: string) => string]> = [
  ['listen to', (r) => `Please listen to ${r} and tell us what stood out.`],
  ['watch', (r) => `Watch ${r}.`],
  ['based on', (r) => `Based on ${r}, what would you do first?`],
  ['looking at', (r) => `Looking at ${r}, what would you change?`],
  ['after listening to', (r) => `After listening to ${r}, what stood out?`],
  ['after watching', (r) => `After watching ${r}, what stood out?`],
  ['what did you think of', (r) => `What did you think of ${r}?`],
  ['what do you think of', (r) => `What do you think of ${r}?`],
  ['your thoughts on', (r) => `Your thoughts on ${r}?`],
];

describe.each(nouns)('media noun "%s"', (noun) => {
  it.each(templates)('%s', (_name, make) => {
    // the requirement spells these two with "the" only
    const dets = _name === 'based on' || _name === 'looking at' ? ['the'] : ['our', 'the', 'this'];
    for (const det of dets) media(make(`${det} ${noun}`), `${det} ${noun}`);
  });
});

describe('parity with the pre-existing media noun "podcast"', () => {
  it.each([
    'Based on the podcast, what would you do first?',
    'Looking at the podcast, what would you change?',
  ])('%j', (q) => media(q, 'the podcast'));
});

describe('surface variants', () => {
  it.each([
    ['PLEASE LISTEN TO THIS AUDIO AND SUMMARIZE IT', 'this audio'],
    ['Listen to the voice memo below and react to it.', 'the voice memo'],
    ['Listen to the audio clip above, then answer.', 'the audio clip'],
    ['Can you listen to our voicemail and respond?', 'our voicemail'],
    ['Watch our webinar!', 'our webinar'],
    ['Watch this livestream; what would you ask?', 'this livestream'],
  ])('%j => %j', media);

  it('pasted text does not stand in for audio', () => {
    const filler = 'The warehouse team ships orders daily and tracks every delay. '.repeat(5);
    media(`Listen to the audio below.\n\n${filler}`, 'the audio');
  });
});

describe('must not flag', () => {
  it.each([
    'Tell us about your experience with audio engineering',
    'Do you have experience editing audio?',
    'Give a talk about your work',
  ])('review negative %j', clean);

  it.each([
    'How do you improve audio quality on a noisy call?',
    'Describe your experience hosting webinars.',
    'Have you ever run a livestream?',
    'Do you send voice notes to teammates?',
    'How quickly do you return a voicemail?',
    'Tell us about a talk you gave.',
    'What did you think of a talk you attended recently?',
    'Talk about the project you are proudest of.',
    'Can you talk to our customers about pricing?',
    'Prepare a talk on any topic you like.',
    'Do you consent to an interview recording?',
    'Have you edited short video clips for social media?',
    'We use Clipchamp. How comfortable are you clipping highlights?',
  ])('ordinary question %j', clean);

  // content noun used as a modifier is not a reference
  it.each([
    'Your thoughts on our audio engineering practices?',
    'Review our audio pipeline.',
    'What do you think of our webinar platform?',
    'Based on the livestream infrastructure you have used, what would you pick?',
    'What do you think of the voicemail system?',
    'Your thoughts on the talk track our sales team uses?',
  ])('modifier use %j', clean);
});
