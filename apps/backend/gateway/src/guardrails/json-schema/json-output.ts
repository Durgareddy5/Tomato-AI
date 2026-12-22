import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { maskPii } from '../pii/mask';

/**
 * Checks a JSON answer against the client's `response_format.json_schema`
 * (§8.4) with ajv.
 *
 * Schemas come from clients, so:
 * - compiled once per distinct schema and cached (bounded, least recently
 *   used first out): compiling is the expensive part;
 * - `strict: false`: an unknown keyword is ignored, as OpenAI does, instead
 *   of failing the request; formats are not checked (no format plugin);
 * - a schema ajv cannot compile (an unresolvable $ref, say) means the answer
 *   is `unchecked`: we never fail a request over a schema we cannot use.
 *
 * The error list feeds the one repair attempt, which goes upstream, so it
 * must not carry PII: a JSON syntax error is reported without the parser's
 * excerpt of the text, and anything the detector finds in the messages is
 * masked.
 */
export type SchemaCheck =
  | { result: 'valid' }
  | { result: 'invalid'; errors: string[] }
  | { result: 'unchecked'; reason: 'schema_unusable' };

const MAX_CACHED_SCHEMAS = 256;
const MAX_ERRORS = 10;

export class JsonOutputValidator {
  private readonly ajv = new Ajv({
    allErrors: true,
    strict: false,
    validateFormats: false,
    logger: false,
  });
  private readonly cache = new Map<string, ValidateFunction | null>();

  check(schema: Record<string, unknown>, text: string | null): SchemaCheck {
    const validate = this.compiled(schema);
    if (!validate) return { result: 'unchecked', reason: 'schema_unusable' };
    if (text === null || text.trim() === '') {
      return { result: 'invalid', errors: ['the response was empty; a JSON value is required'] };
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { result: 'invalid', errors: ['the response is not valid JSON'] };
    }
    if (validate(value)) return { result: 'valid' };
    return { result: 'invalid', errors: describe(validate.errors ?? []) };
  }

  private compiled(schema: Record<string, unknown>): ValidateFunction | null {
    const id = JSON.stringify(schema);
    if (this.cache.has(id)) {
      const hit = this.cache.get(id)!;
      this.cache.delete(id); // re-insert: most recently used last
      this.cache.set(id, hit);
      return hit;
    }
    let validate: ValidateFunction | null;
    try {
      validate = this.ajv.compile(schema);
    } catch {
      validate = null;
    }
    // ajv keeps compiled schemas by $id: drop them, our cache is the one that counts.
    this.ajv.removeSchema();
    if (this.cache.size >= MAX_CACHED_SCHEMAS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(id, validate);
    return validate;
  }
}

/** `/items/0/price: must be number`, at most MAX_ERRORS, PII masked. */
function describe(errors: ErrorObject[]): string[] {
  const lines = errors
    .slice(0, MAX_ERRORS)
    .map((e) => `${e.instancePath || '(root)'}: ${e.message ?? 'is invalid'}`);
  if (errors.length > MAX_ERRORS) lines.push(`… and ${errors.length - MAX_ERRORS} more`);
  return lines.map(maskPii);
}

/** The instruction for the one repair attempt. */
export function repairInstruction(errors: readonly string[]): string {
  return [
    'Your previous response did not match the required JSON schema.',
    'Problems found:',
    ...errors.map((e) => `- ${e}`),
    'Reply again with only the corrected JSON, matching the schema exactly, and nothing else.',
  ].join('\n');
}
