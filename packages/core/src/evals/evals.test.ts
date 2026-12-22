import { describe, expect, it } from 'vitest';
import { evalCaseSchema } from './eval-case';
import { overlaps, percentile, wilsonInterval } from './eval-stats';
import { fieldAt, parseJsonAnswer, sameValue, scoreCase, type ModelOutput } from './scorers';

const text = (content: string | null): ModelOutput => ({ content, toolCalls: [] });
const input = { messages: [{ role: 'user' as const, content: 'Can I get a refund?' }] };

describe('evalCaseSchema', () => {
  it('fills defaults and keeps the scorer with its expectation', () => {
    const c = evalCaseSchema.parse({
      name: 'late delivery',
      input,
      scorer: 'exact_decision',
      expected: { decision: 'refunded' },
    });
    expect(c).toMatchObject({
      input: { variables: {} },
      expected: { decision: 'refunded', field: 'decision' },
    });
  });

  it.each([
    ['an unknown scorer', { name: 'x', input, scorer: 'llm_judge', expected: {} }],
    [
      'a conversation ending with the assistant',
      {
        name: 'x',
        scorer: 'exact_decision',
        expected: { decision: 'a' },
        input: { messages: [{ role: 'assistant', content: 'hi' }] },
      },
    ],
    ['no fields', { name: 'x', input, scorer: 'json_field', expected: { fields: {} } }],
    [
      'a bad field path',
      { name: 'x', input, scorer: 'json_field', expected: { fields: { 'a..b': 1 } } },
    ],
    ['no tools', { name: 'x', input, scorer: 'expected_tools', expected: { tools: [] } }],
    [
      'an unknown key',
      { name: 'x', input, scorer: 'exact_decision', expected: { decision: 'a', extra: 1 } },
    ],
  ])('refuses %s', (_what, c) => {
    expect(evalCaseSchema.safeParse(c).success).toBe(false);
  });
});

describe('parseJsonAnswer', () => {
  it('finds the object in plain JSON, a fence, or surrounded by text', () => {
    expect(parseJsonAnswer('{"decision":"refunded"}')).toEqual({ decision: 'refunded' });
    expect(parseJsonAnswer('Sure:\n```json\n{"decision": "escalated"}\n```')).toEqual({
      decision: 'escalated',
    });
    expect(parseJsonAnswer('Decision: {"decision":"not_eligible"} — sorry.')).toEqual({
      decision: 'not_eligible',
    });
  });

  it('is undefined for no JSON object', () => {
    for (const t of [null, '', 'refunded', '[1,2]', '{broken'])
      expect(parseJsonAnswer(t)).toBeUndefined();
  });
});

describe('sameValue / fieldAt', () => {
  it('strings ignore case and spaces; other values compare as JSON, key order aside', () => {
    expect(sameValue(' Refunded ', 'refunded')).toBe(true);
    expect(sameValue(449, 449)).toBe(true);
    expect(sameValue('449', 449)).toBe(false);
    expect(sameValue({ b: 1, a: [1, 2] }, { a: [1, 2], b: 1 })).toBe(true);
    expect(sameValue(undefined, null)).toBe(false);
    expect(fieldAt({ a: { b: 2 } }, 'a.b')).toBe(2);
    expect(fieldAt({ a: [1] }, 'a.0')).toBeUndefined();
  });
});

describe('scoreCase', () => {
  const decision = {
    scorer: 'exact_decision' as const,
    expected: { decision: 'refunded', field: 'decision' },
  };

  it('exact_decision', () => {
    expect(scoreCase(decision, text('{"decision":"REFUNDED","reason":"late"}'))).toEqual({
      correct: true,
      validJson: true,
      detail: 'decision = "REFUNDED"',
    });
    expect(scoreCase(decision, text('{"decision":"escalated"}'))).toEqual({
      correct: false,
      validJson: true,
      detail: 'decision: expected "refunded", got "escalated"',
    });
    expect(scoreCase(decision, text('I will refund you'))).toMatchObject({
      correct: false,
      validJson: false,
    });
    expect(
      scoreCase(
        { ...decision, expected: { decision: 'yes', field: 'refund.ok' } },
        text('{"refund":{"ok":"yes"}}'),
      ).correct,
    ).toBe(true);
  });

  it('json_field', () => {
    const c = {
      scorer: 'json_field' as const,
      expected: { fields: { decision: 'refunded', amount: 449 } },
    };
    expect(scoreCase(c, text('{"decision":"refunded","amount":449}')).correct).toBe(true);
    expect(scoreCase(c, text('{"decision":"refunded","amount":"449"}'))).toMatchObject({
      correct: false,
      detail: 'amount: expected 449, got "449"',
    });
  });

  it('expected_tools: names in order, and listed arguments', () => {
    const c = {
      scorer: 'expected_tools' as const,
      expected: {
        tools: ['get_order_details'],
        arguments: { get_order_details: { order_id: 'TMT-1042' } },
      },
    };
    const call = (args: string) => ({
      content: null,
      toolCalls: [{ name: 'get_order_details', arguments: args }],
    });
    expect(scoreCase(c, call('{"order_id":"tmt-1042"}'))).toEqual({
      correct: true,
      validJson: true,
      detail: 'called get_order_details',
    });
    expect(scoreCase(c, call('{"order_id":"TMT-9"}')).correct).toBe(false);
    expect(scoreCase(c, call('{not json'))).toMatchObject({ correct: false, validJson: false });
    expect(scoreCase(c, text('Let me check.'))).toMatchObject({
      correct: false,
      detail: 'tools: expected [get_order_details], got []',
    });
    const two = {
      content: null,
      toolCalls: [
        { name: 'a', arguments: '{}' },
        { name: 'b', arguments: '{}' },
      ],
    };
    expect(
      scoreCase({ scorer: 'expected_tools', expected: { tools: ['b', 'a'] } }, two).correct,
    ).toBe(false);
  });
});

describe('stats', () => {
  it('Wilson 95% interval (checked against the textbook formula)', () => {
    expect(wilsonInterval(20, 25)).toEqual({ low: 0.6087, high: 0.9114 });
    expect(wilsonInterval(25, 25)).toEqual({ low: 0.8668, high: 1 });
    expect(wilsonInterval(0, 25)).toEqual({ low: 0, high: 0.1332 });
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  it('nearest-rank percentile', () => {
    expect(percentile([5, 1, 3, 2, 4], 0.95)).toBe(5);
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([], 0.5)).toBeNull();
  });

  it('overlap means within noise', () => {
    expect(overlaps(wilsonInterval(20, 25), wilsonInterval(23, 25))).toBe(true);
    expect(overlaps(wilsonInterval(5, 25), wilsonInterval(24, 25))).toBe(false);
  });
});
