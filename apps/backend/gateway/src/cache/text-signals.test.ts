import { describe, expect, it } from 'vitest';
import {
  contextSignalOf,
  guardViolation,
  isPersonal,
  matchFactsOf,
  normalizeQuery,
  wordsOf,
} from './text-signals';

describe('normalizeQuery', () => {
  it('ignores case, spacing, full-width forms and trailing punctuation', () => {
    expect(normalizeQuery('  What are your   delivery HOURS?? ')).toBe(
      'what are your delivery hours',
    );
    expect(normalizeQuery('ＷＨＡＴ is GST！')).toBe('what is gst');
    expect(normalizeQuery('रिफंड कब मिलेगा।')).toBe('रिफंड कब मिलेगा');
  });

  it('keeps punctuation inside the question', () => {
    expect(normalizeQuery('Is it 2.5 kg?')).toBe('is it 2.5 kg');
  });

  it('turns a question of only punctuation into nothing', () => {
    expect(normalizeQuery('???')).toBe('');
  });
});

describe('wordsOf', () => {
  it('keeps contractions and Devanagari words whole', () => {
    expect(wordsOf("Can't I cancel?")).toEqual(["can't", 'i', 'cancel']);
    expect(wordsOf('रिफंड नहीं मिला')).toEqual(['रिफंड', 'नहीं', 'मिला']);
  });
});

describe('contextSignalOf', () => {
  it.each([
    ['Where is order TMT-1042?', 'id'],
    ['status of ORD1234', 'id'],
    ['call 98765 43210', 'pii'],
    ['mail me at a@b.co', 'pii'],
    ['my token is [PHONE_1a2b3c4d5e]', 'pii'],
    ['refund of ₹499', 'amount'],
    ['refund of Rs. 499', 'amount'],
    ['it costs 20 rupees', 'amount'],
    ['$5 off', 'amount'],
    ['delivered on 12/03/2026', 'date'],
    ['delivered on 3rd March', 'date'],
    ['since March 3', 'date'],
    ['is the store open today', 'relative_time'],
    ['kal delivery hogi?', 'relative_time'],
    ['कल डिलीवरी होगी?', 'relative_time'],
    ['reference 1234567', 'long_number'],
  ])('%s -> %s', (text, signal) => {
    expect(contextSignalOf(text)).toBe(signal);
  });

  it.each([
    'What are your delivery hours?',
    'Do you sell 5kg rice bags?',
    'Open at 10am on weekdays?',
    'Is the 4K TV in stock?',
    'How many days does a refund take?',
    'कलम कहाँ मिलेगी?', // contains कल, but is another word
    'Is the store open on Sundays?',
  ])('no signal: %s', (text) => {
    expect(contextSignalOf(text)).toBeUndefined();
  });

  it('keeps no state between calls (no global regex)', () => {
    for (let i = 0; i < 3; i++) expect(contextSignalOf('[EMAIL_00ff00ff00]')).toBe('pii');
  });
});

describe('isPersonal', () => {
  it.each([
    'Where is my order?',
    'Can I get a refund?',
    'I paid twice for the same thing',
    'We ordered the wrong size',
    'Please refund me',
    'mera order kab aayega',
    'मेरा रिफंड कब आएगा',
    'क्या मैं ऑर्डर बदल सकता हूँ',
  ])('personal: %s', (text) => {
    expect(isPersonal(text)).toBe(true);
  });

  it.each([
    'How do I reset a password?',
    'Can I reset the password from the app?',
    'What is the refund policy?',
    'How long does delivery take?',
    'रिफंड नीति क्या है',
  ])('not personal: %s', (text) => {
    expect(isPersonal(text)).toBe(false);
  });
});

describe('guardViolation', () => {
  const check = (a: string, b: string) => guardViolation(matchFactsOf(a), matchFactsOf(b));

  it('lets real paraphrases through (the similarity decides)', () => {
    expect(
      check('What are your delivery hours?', 'Until what time do you deliver orders?'),
    ).toBeUndefined();
    expect(check('delivery hours what are they', 'What are the delivery hours')).toBeUndefined();
  });

  it('refuses different numbers', () => {
    expect(check('Is the 5 kg bag in stock', 'Is the 10 kg bag in stock')).toBe('numbers');
  });

  it('refuses different days and months', () => {
    expect(check('delivery hours on Sunday', 'delivery hours on Monday')).toBe('calendar');
    expect(check('Are you open in May', 'Are you open in June')).toBe('calendar');
    // plural and singular are the same day
    expect(check('open on Sundays for pickup orders', 'open on sunday for pickup orders')).toBe(
      undefined,
    );
  });

  it('refuses a negated question', () => {
    expect(check('Can I cancel after dispatch', "Can't I cancel after dispatch")).toBe('negation');
    expect(check('रिफंड मिलेगा क्या अभी', 'रिफंड नहीं मिलेगा क्या अभी')).toBe('negation');
  });

  it('refuses another writing system', () => {
    expect(check('refund kitne din mein aata hai', 'रिफंड कितने दिन में आता है')).toBe('script');
  });

  it('refuses a swap of one or two content words', () => {
    expect(check('How spicy is the paneer tikka', 'How spicy is the chicken tikka')).toBe(
      'word_swap',
    );
  });
});
