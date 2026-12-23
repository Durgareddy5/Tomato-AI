import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { maskEmail, notifyCustomer } from './refund-tools';
import { TOOL_DEFINITIONS, TOOLS } from './registry';
import { normalizeOrderId } from './tool-types';

const promptFile = JSON.parse(
  readFileSync(
    new URL('../../../../../../evaluation/prompts/refund-agent.json', import.meta.url),
    'utf8',
  ),
) as {
  versions: Array<{
    template: string;
    variables: Array<{ name: string }>;
    config: { tools: unknown };
  }>;
  labels: Record<string, number>;
};

describe('tool registry', () => {
  it('the registry prompt offers exactly the tools the code defines', () => {
    const production = promptFile.versions[promptFile.labels.production! - 1]!;
    expect(production.config.tools).toEqual(JSON.parse(JSON.stringify(TOOL_DEFINITIONS)));
  });

  it('the prompt uses only the variables the agent fills in', () => {
    for (const v of promptFile.versions) {
      expect(v.variables.map((x) => x.name).sort()).toEqual(['customer_name', 'today']);
    }
  });

  it('every definition has a handler, and every handler a definition', () => {
    expect(TOOL_DEFINITIONS.map((d) => d.function.name).sort()).toEqual([...TOOLS.keys()].sort());
  });

  it("each handler accepts its schema's required arguments and nothing undeclared", () => {
    const sample: Record<string, unknown> = {
      order_id: 'TMT-20001',
      eligibility_token: 'v1.a.b',
      template: 'refund_approved',
      reason: 'Customer asked for a person.',
    };
    for (const d of TOOL_DEFINITIONS) {
      const tool = TOOLS.get(d.function.name)!;
      const required = Object.fromEntries(
        d.function.parameters.required.map((k) => [k, sample[k]]),
      );
      expect(tool.args.safeParse(required).success, d.function.name).toBe(true);
      // No tool takes who the customer is, or an amount: those come from the session and the system.
      expect(tool.args.safeParse({ ...required, customer_id: 'x' }).success).toBe(false);
      expect(tool.args.safeParse({ ...required, amount_inr: '1.00' }).success).toBe(false);
    }
  });
});

describe('order ids', () => {
  it.each([
    ['TMT-20001', 'TMT-20001'],
    ['tmt-20001', 'TMT-20001'],
    ['TMT20001', 'TMT-20001'],
    [' 20001 ', 'TMT-20001'],
    ['99999', 'TMT-99999'],
  ])('reads %s as %s', (raw, id) => {
    expect(normalizeOrderId(raw)).toBe(id);
  });

  it.each(['', 'ABC-1', 'TMT-12', "TMT-1'; DROP TABLE", '../TMT-20001'])('refuses %s', (raw) => {
    expect(normalizeOrderId(raw)).toBeUndefined();
  });
});

describe('notify_customer arguments', () => {
  const parse = (note: string) =>
    notifyCustomer.args.safeParse({ order_id: 'TMT-1', template: 'refund_approved', note });

  it('accepts a short plain note, whitespace collapsed', () => {
    const r = parse('  Thanks for\nyour patience!  ');
    expect(r.success && r.data.note).toBe('Thanks for your patience!');
  });

  it.each([
    'Claim it at https://evil.example/pay',
    'visit www.tomato-refunds.co now',
    'log in at tomato-refunds.com',
    'x'.repeat(301),
  ])('refuses %s', (note) => {
    expect(parse(note).success).toBe(false);
  });

  it('refuses a template outside the fixed list', () => {
    expect(notifyCustomer.args.safeParse({ order_id: 'TMT-1', template: 'custom' }).success).toBe(
      false,
    );
  });

  it('shows the model a masked recipient only', () => {
    expect(maskEmail('asha@demo.tomato')).toBe('a***@demo.tomato');
  });
});
