import { describe, expect, it } from 'vitest';
import {
  placeholdersOf,
  promptConfigSchema,
  promptVariablesSchema,
  renderTemplate,
  templateProblems,
  variableProblems,
  type PromptVariable,
} from './prompt-template';

const vars = (...v: Array<Partial<PromptVariable> & { name: string }>): PromptVariable[] =>
  v.map((x) => ({ type: 'string', required: true, ...x }));

describe('templateProblems', () => {
  it('accepts declared, used placeholders (with or without spaces) and JSON examples', () => {
    const t = 'You help {{ customer }} with order {{order_id}}. Answer like {"a":{"b":1}}.';
    expect(templateProblems(t, vars({ name: 'customer' }, { name: 'order_id' }))).toEqual([]);
    expect(placeholdersOf(t)).toEqual(['customer', 'order_id']);
  });

  it('refuses undeclared placeholders, unused declarations, stray {{ and empty text', () => {
    expect(templateProblems('Hi {{name}}', [])).toEqual(['{{name}} is not a declared variable']);
    expect(templateProblems('Hi', vars({ name: 'name' }))).toEqual([
      'variable "name" is declared but never used',
    ]);
    expect(templateProblems('Hi {{ order id }}', [])).toEqual([
      '"{{" must start a {{variable}} placeholder (letters, digits and _)',
    ]);
    expect(templateProblems('   ', [])).toEqual(['the template is empty']);
  });
});

describe('variableProblems', () => {
  const declared = vars(
    { name: 'customer' },
    { name: 'note', required: false },
    { name: 'amount', type: 'number' },
    { name: 'items', type: 'integer' },
    { name: 'vip', type: 'boolean' },
  );
  const ok = { customer: 'Asha', amount: 449.5, items: 2, vip: false };

  it('accepts valid values; optional ones may be missing or null', () => {
    expect(variableProblems(declared, ok)).toEqual([]);
    expect(variableProblems(declared, { ...ok, note: null })).toEqual([]);
  });

  it('reports every problem with its variable name', () => {
    expect(variableProblems(declared, { amount: '449', items: 2.5, vip: 'no', extra: 1 })).toEqual([
      { name: 'extra', message: '"extra" is not a variable of this prompt' },
      { name: 'customer', message: '"customer" is required' },
      { name: 'amount', message: '"amount" must be a number' },
      { name: 'items', message: '"items" must be an integer' },
      { name: 'vip', message: '"vip" must be true or false' },
    ]);
    expect(variableProblems(declared, [])).toEqual([
      { name: '', message: 'variables must be an object' },
    ]);
    expect(variableProblems(declared, { ...ok, customer: 'x'.repeat(10_001) })[0]!.name).toBe(
      'customer',
    );
    expect(variableProblems(declared, { ...ok, amount: Number.NaN })[0]!.name).toBe('amount');
  });

  it('treats no variables as {}', () => {
    expect(variableProblems([], undefined)).toEqual([]);
  });
});

describe('renderTemplate', () => {
  it('replaces placeholders in one pass: values are never rendered again', () => {
    expect(renderTemplate('Hi {{name}}, {{ name }}! {{x}}', { name: '{{x}}', x: 7 })).toBe(
      'Hi {{x}}, {{x}}! 7',
    );
  });

  it('renders a missing optional variable as nothing', () => {
    expect(renderTemplate('[{{note}}]', {})).toBe('[]');
  });
});

describe('schemas', () => {
  it('variable names are unique and well formed', () => {
    expect(promptVariablesSchema.safeParse(vars({ name: 'a' }, { name: 'a' })).success).toBe(false);
    expect(promptVariablesSchema.safeParse(vars({ name: '1a' })).success).toBe(false);
    expect(promptVariablesSchema.parse([{ name: 'a', type: 'string' }])).toEqual([
      { name: 'a', type: 'string', required: true },
    ]);
  });

  it('config holds request settings but never the model', () => {
    expect(
      promptConfigSchema.safeParse({
        temperature: 0,
        max_tokens: 300,
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'd', schema: { type: 'object' } },
        },
        tools: [{ type: 'function', function: { name: 'get_order_details', parameters: {} } }],
        tool_choice: 'auto',
      }).success,
    ).toBe(true);
    expect(promptConfigSchema.safeParse({ model: 'gpt-oss-20b' }).success).toBe(false);
    expect(promptConfigSchema.safeParse({ temperature: 3 }).success).toBe(false);
  });
});
