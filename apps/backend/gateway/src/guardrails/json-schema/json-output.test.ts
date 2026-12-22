import { describe, expect, it } from 'vitest';
import { JsonOutputValidator, repairInstruction } from './json-output';

const schema = {
  type: 'object',
  properties: {
    order_id: { type: 'string', pattern: '^TMT-\\d+$' },
    refund_inr: { type: 'number', minimum: 0 },
  },
  required: ['order_id', 'refund_inr'],
  additionalProperties: false,
};

describe('JsonOutputValidator', () => {
  const v = new JsonOutputValidator();

  it('valid JSON that matches the schema', () => {
    expect(v.check(schema, '{"order_id":"TMT-1042","refund_inr":499.5}')).toEqual({
      result: 'valid',
    });
  });

  it('lists what is wrong, by path', () => {
    const r = v.check(schema, '{"order_id":"1042","refund_inr":-1,"extra":true}');
    expect(r.result).toBe('invalid');
    const errors = r.result === 'invalid' ? r.errors : [];
    expect(errors).toEqual(
      expect.arrayContaining([
        '(root): must NOT have additional properties',
        '/order_id: must match pattern "^TMT-\\d+$"',
        '/refund_inr: must be >= 0',
      ]),
    );
  });

  it('not JSON or empty: invalid, without echoing the text (it may hold PII)', () => {
    const notJson = v.check(schema, 'Sure! Call 9876543210 {oops');
    expect(notJson).toEqual({ result: 'invalid', errors: ['the response is not valid JSON'] });
    expect(v.check(schema, null)).toMatchObject({ result: 'invalid' });
    expect(v.check(schema, '   ')).toMatchObject({ result: 'invalid' });
  });

  it('masks PII that would reach the repair prompt through an error', () => {
    const r = v.check(
      { type: 'object', additionalProperties: { type: 'number' } },
      '{"9876543210":"x"}',
    );
    const errors = r.result === 'invalid' ? r.errors : [];
    expect(errors.join('\n')).not.toContain('9876543210');
    expect(errors.join('\n')).toContain('[PHONE_REDACTED]');
  });

  it('a schema ajv cannot compile: unchecked, never an error', () => {
    expect(v.check({ $ref: '#/definitions/missing' }, '{}')).toEqual({
      result: 'unchecked',
      reason: 'schema_unusable',
    });
  });

  it('ignores unknown keywords and formats instead of failing (strict: false)', () => {
    expect(v.check({ type: 'string', format: 'email', 'x-ui': 1 }, '"not an email"')).toEqual({
      result: 'valid',
    });
  });

  it('reuses one compiled schema, and two schemas with the same $id do not clash', () => {
    const a = { $id: 'https://x/s', type: 'number' };
    const b = { $id: 'https://x/s', type: 'string' };
    expect(v.check(a, '1')).toEqual({ result: 'valid' });
    expect(v.check(b, '"x"')).toEqual({ result: 'valid' });
    expect(v.check(a, '"x"').result).toBe('invalid');
  });

  it('caps the list at 10 problems', () => {
    const many = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 15 }, (_, i) => [`f${i}`, { type: 'number' }]),
      ),
    };
    const data = JSON.stringify(
      Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}`, 'x'])),
    );
    const r = v.check(many, data);
    const errors = r.result === 'invalid' ? r.errors : [];
    expect(errors).toHaveLength(11);
    expect(errors.at(-1)).toBe('… and 5 more');
  });

  it('the repair instruction lists the problems', () => {
    expect(repairInstruction(['/a: must be number'])).toContain('- /a: must be number');
  });
});
