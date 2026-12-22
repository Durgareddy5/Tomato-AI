import { z } from 'zod';

/**
 * Prompt templates (docs/ARCHITECTURE.md §11.1): one module for the control
 * plane (checks a version before storing it), the gateway (renders a label
 * for a request) and the eval runner (renders an exact version). The bounds
 * match infra/migrations/011_prompts_evals.sql.
 *
 * Templates are logic-free: `{{name}}` is the only syntax, so a template can
 * never run code, loop or read anything but its declared variables.
 * Rendering is a single pass: a value containing `{{x}}` stays literal text.
 */

/** Prompt and dataset names: lower case, like `refund-assistant`. */
export const PROMPT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Labels: `production`, `staging`, `canary-1`. */
export const PROMPT_LABEL_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** The label a request gets when it names none. */
export const DEFAULT_PROMPT_LABEL = 'production';

export const PROMPT_VARIABLE_TYPES = ['string', 'number', 'integer', 'boolean'] as const;
export type PromptVariableType = (typeof PROMPT_VARIABLE_TYPES)[number];

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** The longest value a string variable may have. */
export const MAX_VARIABLE_CHARS = 10_000;
export const MAX_TEMPLATE_CHARS = 20_000;

export const promptVariableSchema = z
  .object({
    name: z.string().regex(VARIABLE_NAME, 'a variable name is letters, digits and _'),
    type: z.enum(PROMPT_VARIABLE_TYPES),
    required: z.boolean().default(true),
    description: z.string().max(200).optional(),
  })
  .strict();

export const promptVariablesSchema = z
  .array(promptVariableSchema)
  .max(50)
  .refine((vs) => new Set(vs.map((v) => v.name)).size === vs.length, {
    message: 'variable names must be unique',
  });

export type PromptVariable = z.infer<typeof promptVariableSchema>;

/**
 * Recommended request settings of a version (§11.1). Never the model:
 * evals compare one version across models. The gateway re-validates the
 * final request, so these only need the right shapes here.
 */
export const promptConfigSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().gt(0).max(1).optional(),
    max_tokens: z.number().int().min(1).max(65_536).optional(),
    response_format: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('text') }).strict(),
        z.object({ type: z.literal('json_object') }).strict(),
        z
          .object({
            type: z.literal('json_schema'),
            json_schema: z
              .object({
                name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
                description: z.string().max(500).optional(),
                schema: z.record(z.string(), z.unknown()),
                strict: z.boolean().optional(),
              })
              .strict(),
          })
          .strict(),
      ])
      .optional(),
    tools: z
      .array(
        z
          .object({
            type: z.literal('function'),
            function: z
              .object({
                name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
                description: z.string().max(1024).optional(),
                parameters: z.record(z.string(), z.unknown()).optional(),
              })
              .strict(),
          })
          .strict(),
      )
      .min(1)
      .max(64)
      .optional(),
    tool_choice: z
      .union([
        z.enum(['none', 'auto', 'required']),
        z
          .object({
            type: z.literal('function'),
            function: z.object({ name: z.string().min(1) }).strict(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict();

export type PromptConfig = z.infer<typeof promptConfigSchema>;

/** `{{ name }}`: optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;

/** The variable names a template uses, in order of first use. */
export function placeholdersOf(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/**
 * What is wrong with a template and its declarations, or [] when it is fine:
 * every placeholder must be declared, every declared variable used (a typo
 * in either place is caught when the version is created, not when a
 * customer's request renders it), and no other `{{` / `}}` may remain.
 */
export function templateProblems(template: string, variables: readonly PromptVariable[]): string[] {
  const problems: string[] = [];
  if (template.trim() === '') problems.push('the template is empty');
  if (template.length > MAX_TEMPLATE_CHARS) {
    problems.push(`the template is longer than ${MAX_TEMPLATE_CHARS} characters`);
  }
  const used = placeholdersOf(template);
  const declared = new Set(variables.map((v) => v.name));
  for (const name of used) {
    if (!declared.has(name)) problems.push(`{{${name}}} is not a declared variable`);
  }
  for (const v of variables) {
    if (!used.includes(v.name)) problems.push(`variable "${v.name}" is declared but never used`);
  }
  // A "{{" that is not a placeholder is a typo ("{{ order id }}"). A lone
  // "}}" is not checked: nested JSON in an example ends with one.
  if (template.replace(PLACEHOLDER, '').includes('{{')) {
    problems.push('"{{" must start a {{variable}} placeholder (letters, digits and _)');
  }
  return problems;
}

export interface VariableProblem {
  /** The variable's name, or '' for the whole object. */
  name: string;
  message: string;
}

/**
 * What is wrong with the values sent for a version's variables: unknown
 * names, missing required ones, wrong types, strings too long. [] = fine.
 */
export function variableProblems(
  variables: readonly PromptVariable[],
  values: unknown,
): VariableProblem[] {
  if (values === undefined || values === null) values = {};
  if (typeof values !== 'object' || Array.isArray(values)) {
    return [{ name: '', message: 'variables must be an object' }];
  }
  const given = values as Record<string, unknown>;
  const problems: VariableProblem[] = [];
  const declared = new Map(variables.map((v) => [v.name, v]));
  for (const name of Object.keys(given)) {
    if (!declared.has(name))
      problems.push({ name, message: `"${name}" is not a variable of this prompt` });
  }
  for (const v of variables) {
    const value = given[v.name];
    if (value === undefined || value === null) {
      if (v.required) problems.push({ name: v.name, message: `"${v.name}" is required` });
      continue;
    }
    const bad = typeProblem(v, value);
    if (bad) problems.push({ name: v.name, message: bad });
  }
  return problems;
}

function typeProblem(v: PromptVariable, value: unknown): string | undefined {
  switch (v.type) {
    case 'string':
      if (typeof value !== 'string') return `"${v.name}" must be a string`;
      if (value.length > MAX_VARIABLE_CHARS) {
        return `"${v.name}" is longer than ${MAX_VARIABLE_CHARS} characters`;
      }
      return undefined;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? undefined
        : `"${v.name}" must be a number`;
    case 'integer':
      return Number.isSafeInteger(value) ? undefined : `"${v.name}" must be an integer`;
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `"${v.name}" must be true or false`;
  }
}

/**
 * The template with every placeholder replaced by its value (an optional
 * variable that was not sent renders as ''). Call variableProblems first.
 */
export function renderTemplate(template: string, values: Record<string, unknown> = {}): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    const value = values[name];
    return value === undefined || value === null ? '' : String(value);
  });
}
