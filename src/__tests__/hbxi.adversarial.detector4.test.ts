import { detectUnseenContent } from '../utils/detectUnseenContent';

const flags = (q: string) => expect(detectUnseenContent(q)).not.toBeNull();
const clean = (q: string) => expect(detectUnseenContent(q)).toBeNull();
const filler = 'lorem ipsum dolor sit amet '.repeat(12);

describe('R2/R3/R4: "open to X" is availability, not the directive "open"', () => {
  it.each([
    'Open to working from the Berlin site?',
    'Also, open to working from the Berlin site?',
    'Are you open to travel? https://acme.com',
    'Are you open to relocating? Our offices: www.acme.com/offices',
  ])('does not flag %j', clean);
});

describe('C1/C3: the content noun is only a modifier of a non-content noun', () => {
  it.each([
    'What do you think about the site reliability engineering role?',
    'What do you think about the product management career path?',
    'After reviewing the product requirements, how do you estimate?',
  ])('does not flag %j', clean);
});

describe('plan "Not flagged": questions about the job description', () => {
  it.each([
    'After reading this job post, why are you interested?',
    'What did you think of this job post?',
  ])('does not flag %j', clean);
});

describe('C5: pasted text cannot stand in for a second, non-text reference', () => {
  it.each([
    'Read the case study below and the homepage.',
    'Read the case study below, then review our repo.',
    'Read the case study below and visit our homepage.',
  ])('flags %j', (q) => flags(`${q}\n${filler}`));
});
