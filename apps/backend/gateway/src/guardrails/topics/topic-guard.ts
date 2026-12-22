import type { ChatRequest } from '@tomato/providers';

/**
 * Blocked topics, phrase matching (§8.3). Embedding similarity joins in
 * Phase 8, reusing the embedding the semantic cache computes anyway.
 *
 * A topic matches when its words appear in order as whole words, in any
 * case, with any punctuation or spacing between them, and with a plain
 * plural ending: "crypto trading" matches "Crypto-Trading" and "crypto
 * tradings", never "cryptocurrency trading" (a different word). Unicode
 * aware (letters, combining marks and digits of any script), so Hindi
 * topics work too.
 *
 * What is checked: the users' messages. The system prompt and tool output
 * are the team's own application, not its users.
 */
const WORD_CHAR = String.raw`[\p{L}\p{M}\p{N}]`;
const NOT_WORD = String.raw`[^\p{L}\p{M}\p{N}]+`;

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

export function topicPattern(topic: string): string | undefined {
  const words = normalize(topic)
    .split(new RegExp(NOT_WORD, 'u'))
    .filter((w) => w.length > 0);
  if (words.length === 0) return undefined; // only punctuation: matches nothing
  return words.map((w) => `${escape(w)}(?:s|es)?`).join(NOT_WORD);
}

interface CompiledTopics {
  any: RegExp | undefined;
  each: Array<{ topic: string; pattern: RegExp }>;
}

const compiled = new WeakMap<readonly string[], CompiledTopics>();

/** One combined regex finds whether any topic occurs; the matched text then tells which. */
function compile(topics: readonly string[]): CompiledTopics {
  let entry = compiled.get(topics);
  if (entry) return entry;
  const each: CompiledTopics['each'] = [];
  for (const topic of topics) {
    const pattern = topicPattern(topic);
    if (pattern) each.push({ topic, pattern: new RegExp(`^(?:${pattern})$`, 'u') });
  }
  const alternatives = topics.map(topicPattern).filter((p): p is string => p !== undefined);
  entry = {
    any:
      alternatives.length === 0
        ? undefined
        : new RegExp(`(?<!${WORD_CHAR})(?:${alternatives.join('|')})(?!${WORD_CHAR})`, 'u'),
    each,
  };
  compiled.set(topics, entry);
  return entry;
}

/** The first blocked topic a text mentions, as the team wrote it. */
export function findBlockedTopic(text: string, topics: readonly string[]): string | undefined {
  if (topics.length === 0) return undefined;
  const { any, each } = compile(topics);
  const hit = any?.exec(normalize(text));
  if (!hit) return undefined;
  return each.find((t) => t.pattern.test(hit[0]))?.topic;
}

/** The first blocked topic in the request's user messages. */
export function blockedTopicOf(req: ChatRequest, topics: readonly string[]): string | undefined {
  if (topics.length === 0) return undefined;
  for (const message of req.messages) {
    if (message.role !== 'user') continue;
    const texts =
      typeof message.content === 'string'
        ? [message.content]
        : message.content.map((part) => part.text);
    for (const text of texts) {
      const topic = findBlockedTopic(text, topics);
      if (topic) return topic;
    }
  }
  return undefined;
}
