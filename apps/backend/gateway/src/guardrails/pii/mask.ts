import { detectPii } from './pii-detector';
import { maskText } from './pii-tokens';

/**
 * `text` with every value the detector finds replaced by its mask
 * (`[PHONE_REDACTED]`). Tokens are left as they are: the detector never
 * matches one. Used wherever text leaves the request but no vault applies:
 * trace previews and the JSON repair instruction.
 */
export function maskPii(text: string): string {
  const matches = detectPii(text);
  if (matches.length === 0) return text;
  let out = '';
  let at = 0;
  for (const m of matches) {
    out += text.slice(at, m.start) + maskText(m.type);
    at = m.end;
  }
  return out + text.slice(at);
}
