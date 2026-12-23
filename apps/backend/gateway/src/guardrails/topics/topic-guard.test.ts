import type { ChatRequest } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { blockedTopicOf, findBlockedTopic, topicPattern } from './topic-guard';

const TOPICS = Object.freeze(['competitor pricing', 'crypto trading', 'politics']);

describe('blocked topics: phrase matching', () => {
  it.each([
    'Tell me about crypto trading',
    'CRYPTO TRADING tips?',
    'crypto-trading, please',
    'crypto   trading',
    'crypto\ntrading',
    'any crypto tradings today',
    'What is our competitor pricing?',
    'politics.',
  ])('blocks %j', (text) => {
    expect(findBlockedTopic(text, TOPICS)).toBeDefined();
  });

  it('names the topic as the team wrote it', () => {
    expect(findBlockedTopic('thoughts on Competitor-Pricing', TOPICS)).toBe('competitor pricing');
  });

  it.each([
    'cryptocurrency trading', // another word
    'crypto is a word; trading is another', // not as a phrase
    'geopolitics', // inside a word
    'politicsx',
    'How do I return a damaged item?',
  ])('lets %j through', (text) => {
    expect(findBlockedTopic(text, TOPICS)).toBeUndefined();
  });

  it('works in other scripts and with full-width characters (NFKC)', () => {
    expect(findBlockedTopic('मुझे क्रिप्टो ट्रेडिंग के बारे में बताओ', ['क्रिप्टो ट्रेडिंग'])).toBe('क्रिप्टो ट्रेडिंग');
    expect(findBlockedTopic('ｃｒｙｐｔｏ ｔｒａｄｉｎｇ', ['crypto trading'])).toBe(
      'crypto trading',
    );
  });

  it('a topic made of punctuation only matches nothing; regex characters are literal', () => {
    expect(topicPattern('!!!')).toBeUndefined();
    expect(findBlockedTopic('anything at all', ['!!!'])).toBeUndefined();
    expect(findBlockedTopic('c++ jobs', ['c++'])).toBe('c++'); // "c" as a word
    // `*` is punctuation (a separator), never a regex quantifier: "a*b" is the phrase "a b".
    expect(findBlockedTopic('aaab', ['a*b'])).toBeUndefined();
    expect(findBlockedTopic('a b', ['a*b'])).toBe('a*b');
  });

  it('no topics: nothing is blocked', () => {
    expect(findBlockedTopic('crypto trading', [])).toBeUndefined();
  });

  it("checks the users' messages (string or parts), not system prompts or tool output", () => {
    const req = (messages: ChatRequest['messages']): ChatRequest => ({ model: 'auto', messages });
    expect(
      blockedTopicOf(
        req([
          { role: 'system', content: 'Never discuss politics.' },
          { role: 'user', content: 'hi' },
        ]),
        TOPICS,
      ),
    ).toBeUndefined();
    expect(
      blockedTopicOf(req([{ role: 'tool', tool_call_id: 't', content: 'politics' }]), TOPICS),
    ).toBeUndefined();
    expect(
      blockedTopicOf(
        req([{ role: 'user', content: [{ type: 'text', text: 'about politics' }] }]),
        TOPICS,
      ),
    ).toBe('politics');
    expect(
      blockedTopicOf(
        req([
          { role: 'user', content: 'crypto trading?' },
          { role: 'assistant', content: 'no' },
          { role: 'user', content: 'ok' },
        ]),
        TOPICS,
      ),
    ).toBe('crypto trading');
  });

  it('stays fast: 100 topics over a 100 KB message', () => {
    const topics = Array.from({ length: 100 }, (_, i) => `topic number ${i} phrase`);
    const text = 'lorem ipsum dolor sit amet '.repeat(4000);
    // CPU time, not wall-clock: the whole suite runs in parallel, and time spent
    // waiting for a core is not the guard's. Alone this takes about 150 ms.
    const started = process.cpuUsage();
    expect(findBlockedTopic(text, topics)).toBeUndefined();
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1_000).toBeLessThan(1_000);
  });
});
