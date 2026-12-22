import { detectPii } from '../guardrails/pii/pii-detector';
import { TOKEN_PATTERN } from '../guardrails/pii/pii-tokens';

/**
 * Pure text checks for the semantic cache (§9.3–§9.5). No I/O: they run
 * before any lookup or embedding, so a request that cannot be cached never
 * pays for one. All are deliberately conservative: a false alarm only costs
 * a cache miss, a missed signal could serve a wrong answer.
 */

/** NFKC, lower case, single spaces, no trailing punctuation: the exact-match form. */
export function normalizeQuery(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[\s?!.।。！？]+$/u, '');
}

/** Words (letters, marks, digits; "can't" stays one word), NFKC and lower case. */
export function wordsOf(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []
  );
}

// ------------------------------------------------- personal context signals ---

/**
 * Things that tie an answer to one customer or one moment (§9.3, §9.5):
 * order / account ids, long numbers, amounts, dates and relative times, and
 * PII (values or our tokens). A question with any of them is not cached; an
 * answer with any of them is not stored.
 */
export type ContextSignal = 'pii' | 'id' | 'long_number' | 'amount' | 'date' | 'relative_time';

const UNIT_OR_TIME =
  /^\d+(?:[.,]\d+)?(?:am|pm|st|nd|rd|th|kg|g|gm|gms|mg|ml|l|ltr|km|m|cm|mm|min|mins|hr|hrs|h|s|sec|secs|gb|mb|tb|kb|k|x|p|mp|w|kw|v|mah)$/;

/** Letters and digits mixed, 5+ characters (TMT-1042, ORD1234, A1B2C3), except units and times. */
function hasIdLike(text: string): boolean {
  const tokens = text.normalize('NFKC').match(/[\p{L}\p{N}][\p{L}\p{N}_/-]*[\p{L}\p{N}]/gu) ?? [];
  return tokens.some(
    (t) =>
      t.length >= 5 && /\p{N}/u.test(t) && /\p{L}/u.test(t) && !UNIT_OR_TIME.test(t.toLowerCase()),
  );
}

/**
 * Whole Hindi words. `\b` knows only ASCII word characters, so it can never
 * bound Devanagari: letters and marks are checked on both sides instead
 * (`कल` must not match inside `कलम`).
 */
const hindi = (words: string) => String.raw`(?<![\p{L}\p{M}])(?:${words})(?![\p{L}\p{M}])`;

const LONG_NUMBER = /(?<!\d)\d{6,}(?!\d)/u;
const AMOUNT =
  /(?:₹|\brs\b\.?|\binr\b|\$|\busd\b)\s?\d|\d\s?(?:rupees?|rs\b|inr\b|dollars?|usd\b|lakhs?|crores?|paise)/iu;
const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = new RegExp(
  [
    String.raw`(?<!\d)\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}(?!\d)`,
    String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}\b`,
    String.raw`\b${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?\b`,
  ].join('|'),
  'iu',
);
const RELATIVE_TIME = new RegExp(
  String.raw`\b(?:today|tomorrow|yesterday|tonight|right now|this (?:morning|afternoon|evening|week|weekend|month|year)|next (?:week|weekend|month|year)|last (?:night|week|weekend|month|year)|aaj|kal|parso)\b|${hindi('आज|कल|परसों')}`,
  'iu',
);

/** Not global (TOKEN_PATTERN is), so `test` keeps no state between calls. */
const ANY_TOKEN = new RegExp(TOKEN_PATTERN.source, 'u');

/** The first signal found, or undefined. */
export function contextSignalOf(text: string): ContextSignal | undefined {
  if (ANY_TOKEN.test(text) || detectPii(text).length > 0) return 'pii';
  if (AMOUNT.test(text)) return 'amount';
  if (DATE.test(text)) return 'date';
  if (RELATIVE_TIME.test(text)) return 'relative_time';
  if (LONG_NUMBER.test(text)) return 'long_number';
  if (hasIdLike(text)) return 'id';
  return undefined;
}

// ------------------------------------------------------ personal references ---

/**
 * The asker talks about their own situation (§9.3): "my order", "can I get
 * a refund", "I paid twice". The answer then depends on who asks, so it is
 * never shared. Procedural questions ("how do I reset a password") are fine.
 */
const PERSONAL = [
  /\b(?:my|mine|our|ours|myself|ourselves)\b/iu,
  /\b(?:can|could|may|should|shall|will|would|did|do|am|was|have|had)\s+(?:i|we)\b(?!\s+(?:reset|change|contact|find|use|see|know)\b)/iu,
  /\b(?:i|we)\s*(?:'m|’m|am|was|were|have|'ve|’ve|had|'d|’d|got|paid|ordered|bought|placed|booked|received|returned|cancelled|canceled|made|need|want|didn['’]t|haven['’]t|can['’]t|cannot)\b/iu,
  /\b(?:refund|charge|charged|credit|pay|call|email|text|message|contact|send|give|help)\s+(?:me|us)\b/iu,
  /\b(?:mera|meri|mere|mujhe|hamara|hamari|hamare|humara|humari|humare|maine)\b/iu,
  new RegExp(hindi('मेरा|मेरी|मेरे|मुझे|मैंने|हमारा|हमारी|हमारे|हमें|क्या मैं'), 'u'),
];

export function isPersonal(text: string): boolean {
  return PERSONAL.some((p) => p.test(text));
}

// -------------------------------------------------------------- match guards ---

const NEGATION = new RegExp(
  String.raw`\b(?:not|no|never|none|nothing|nobody|neither|nor|cannot|without|nahi|nahin)\b|n['’]t\b|${hindi('नहीं|मत|न')}`,
  'iu',
);
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
/** Function words only: question words (what, when, where…) carry meaning and are kept. */
const STOPWORDS = new Set(
  (
    'a an the is are was were be been being am do does did to of in on at for from by with and or ' +
    'but if then so as it its this that these those there here have has had please tell know ' +
    'about any some just also get got can could would should will shall may might must you your ' +
    'yours i me my we us our they them their he she his her'
  ).split(' '),
);

/** "hours" and "hour", "sundays" and "sunday" compare equal. */
const singular = (w: string) =>
  w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;

/** What two questions must share exactly before an embedding match counts (§9.4). */
export interface MatchFacts {
  /** Every number, sorted: "order 1234" never matches "order 1235". */
  numbers: string;
  /** Day and month names, sorted: "Sunday" never matches "Monday". */
  calendar: string;
  /** "Can I cancel?" never matches "Can't I cancel?". */
  negated: boolean;
  /** The writing systems used: a Hindi question never gets an English answer. */
  scripts: string;
  /** Content words, for the word-swap guard. */
  content: ReadonlySet<string>;
  words: number;
}

export function matchFactsOf(text: string): MatchFacts {
  const words = wordsOf(text);
  const numbers = (text.normalize('NFKC').match(/\d+(?:[.,]\d+)?/gu) ?? []).sort().join(',');
  const calendar = words
    .map(singular)
    .filter((w) => WEEKDAYS.includes(w) || MONTHS.includes(w))
    .sort()
    .join(',');
  const scripts = new Set<string>();
  for (const ch of text) {
    if (/\p{Script=Latin}/u.test(ch)) scripts.add('latin');
    else if (/\p{Script=Devanagari}/u.test(ch)) scripts.add('devanagari');
    else if (/\p{L}/u.test(ch)) scripts.add('other');
  }
  return {
    numbers,
    calendar,
    negated: NEGATION.test(text),
    scripts: [...scripts].sort().join(','),
    content: new Set(words.map(singular).filter((w) => !STOPWORDS.has(w))),
    words: words.length,
  };
}

/**
 * Why a similar-looking cached question is not the same question, or
 * undefined if nothing contradicts the match (the similarity decides).
 *
 * The word-swap guard: embeddings rate "delivery hours on Sunday" and
 * "… on Monday" as near-identical (0.92 measured), as they do "paneer
 * tikka" and "chicken tikka". When the two questions differ by only one or
 * two content words, the difference is exactly what the user asked about,
 * so it is no match. Real paraphrases differ in more words than that (or
 * in none, only in word order and function words).
 */
export function guardViolation(query: MatchFacts, cached: MatchFacts): string | undefined {
  if (query.numbers !== cached.numbers) return 'numbers';
  if (query.calendar !== cached.calendar) return 'calendar';
  if (query.negated !== cached.negated) return 'negation';
  if (query.scripts !== cached.scripts) return 'script';
  let diff = 0;
  for (const w of query.content) if (!cached.content.has(w)) diff++;
  for (const w of cached.content) if (!query.content.has(w)) diff++;
  if (diff >= 1 && diff <= 2) return 'word_swap';
  return undefined;
}

/** Fewer words than this: exact match only (§9.4). */
export const MIN_SEMANTIC_WORDS = 4;
