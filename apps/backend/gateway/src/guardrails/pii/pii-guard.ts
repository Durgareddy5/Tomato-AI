import type { GuardrailPolicy, PiiMode, PiiType } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { ChatCompletion, ChatRequest } from '@tomato/providers';
import type { PiiCipher } from '../../pii-vault/pii-cipher';
import { vaultKey, type PiiVault, type VaultRecord } from '../../pii-vault/pii-vault';
import { mapRequestTexts, requestTexts } from '../request-texts';
import { detectPii, type PiiMatch } from './pii-detector';
import { maskText, TOKEN_PATTERN, tokenName, tokenText } from './pii-tokens';

/**
 * PII guardrail (§8.2): tokenizes the request before it goes upstream and
 * restores the response for the team that sent it.
 *
 * Per request: one detection pass over every text, at most one vault write
 * (only when PII was found), and no vault read in the common case: the
 * model only ever sees this request's messages, so the tokens it can
 * produce are the ones this request created, already known in memory.
 * The vault is read only for a token the client itself sent within a
 * conversation scope.
 */
export type PiiCounts = Partial<Record<PiiType, number>>;

export interface PiiReport {
  mode: PiiMode;
  /** Distinct values found in the request, by type. */
  found: PiiCounts;
  /**
   * not_needed: nothing to store (no PII, or mask mode); stored: the values
   * are in the vault; unavailable / collision: they could not be stored,
   * so the request was masked instead (fail closed).
   */
  vault: 'not_needed' | 'stored' | 'unavailable' | 'collision';
  /** What replaced the values upstream. */
  applied: 'none' | 'tokens' | 'masks';
}

export interface PiiProtection {
  /** What goes upstream. The client's own object is never changed. */
  request: ChatRequest;
  session: PiiSession;
  report: PiiReport;
}

/** The vault scope: the conversation when the client names one, else this request (§8.2). */
export const vaultScope = (ids: { sessionId?: string | undefined; requestId: string }) =>
  ids.sessionId ? `s:${ids.sessionId}` : `r:${ids.requestId}`;

/** Restores tokens in model output. Disabled (a pass-through) unless pii_mode is restore. */
export class PiiSession {
  /** Values restored so far, by type: the restore audit (§8.2). */
  readonly restored: PiiCounts = {};
  private readonly missing = new Set<string>();

  constructor(
    readonly enabled: boolean,
    private readonly known: Map<string, string> = new Map(),
    /** Reads tokens this request did not create (conversation scopes only). */
    private readonly lookup?: (names: string[]) => Promise<Map<string, string>>,
  ) {}

  static disabled(): PiiSession {
    return new PiiSession(false);
  }

  get restoredTotal(): number {
    return Object.values(this.restored).reduce((sum, n) => sum + (n ?? 0), 0);
  }

  /** `text` with every token of this scope replaced by its value; unknown tokens stay. */
  async restore(text: string): Promise<string> {
    if (!this.enabled || !text.includes('[')) return text;
    const unknown = new Set<string>();
    for (const m of text.matchAll(TOKEN_PATTERN)) {
      const name = m[1]!;
      if (!this.known.has(name) && !this.missing.has(name)) unknown.add(name);
    }
    if (unknown.size > 0) await this.fetch([...unknown]);
    return text.replace(TOKEN_PATTERN, (whole, name: string, type: PiiType) => {
      const value = this.known.get(name);
      if (value === undefined) return whole;
      this.restored[type] = (this.restored[type] ?? 0) + 1;
      return value;
    });
  }

  private async fetch(names: string[]): Promise<void> {
    let found = new Map<string, string>();
    if (this.lookup) {
      try {
        found = await this.lookup(names);
      } catch {
        // Vault unreachable: the tokens stay as they are (nothing leaks).
      }
    }
    for (const name of names) {
      const value = found.get(name);
      if (value === undefined) this.missing.add(name);
      else this.known.set(name, value);
    }
  }
}

/** A completion with its content and tool-call arguments restored. */
export async function restoreCompletion(
  completion: ChatCompletion,
  session: PiiSession,
): Promise<ChatCompletion> {
  if (!session.enabled) return completion;
  const choices = await Promise.all(
    completion.choices.map(async (choice) => {
      const { message } = choice;
      const content = message.content === null ? null : await session.restore(message.content);
      const toolCalls =
        message.tool_calls &&
        (await Promise.all(
          message.tool_calls.map(async (call) => ({
            ...call,
            function: {
              ...call.function,
              arguments: await session.restore(call.function.arguments),
            },
          })),
        ));
      return {
        ...choice,
        message: { ...message, content, ...(toolCalls && { tool_calls: toolCalls }) },
      };
    }),
  );
  return { ...completion, choices };
}

interface Value {
  type: PiiType;
  /** As first written in this request. */
  value: string;
  name: string;
  record: VaultRecord;
}

export class PiiGuard {
  constructor(
    private readonly vault: PiiVault,
    private readonly cipher: PiiCipher,
    private readonly logger: Logger,
  ) {}

  async protect(
    req: ChatRequest,
    input: { teamId: string; scope: string; requestId: string; policy: GuardrailPolicy },
  ): Promise<PiiProtection> {
    const { teamId, scope, policy } = input;
    const mode = policy.piiMode;
    const lookup = scope.startsWith('s:') ? this.lookupIn(teamId, scope) : undefined;
    const restoring = mode === 'restore';

    // One detection pass; the results are reused when replacing.
    const matchesOf = new Map<string, PiiMatch[]>();
    const values = new Map<string, Value>();
    for (const text of requestTexts(req)) {
      if (matchesOf.has(text)) continue;
      const matches = detectPii(text);
      matchesOf.set(text, matches);
      for (const m of matches) {
        const id = `${m.type}\u0000${m.canonical}`;
        if (values.has(id)) continue;
        const fingerprint = this.cipher.fingerprint(teamId, scope, m.type, m.canonical);
        const name = tokenName(m.type, fingerprint);
        values.set(id, {
          type: m.type,
          value: m.value,
          name,
          record: { key: vaultKey(teamId, scope, name), fingerprint, value: m.value },
        });
      }
    }

    const found: PiiCounts = {};
    for (const v of values.values()) found[v.type] = (found[v.type] ?? 0) + 1;
    const report = (vault: PiiReport['vault'], applied: PiiReport['applied']): PiiReport => ({
      mode,
      found,
      vault,
      applied,
    });

    if (values.size === 0) {
      // Nothing to hide; a client-sent token of this conversation can still be restored.
      return {
        request: req,
        session: new PiiSession(restoring, new Map(), lookup),
        report: report('not_needed', 'none'),
      };
    }

    const replaceWith = (replacement: (v: Value) => string) =>
      mapRequestTexts(req, (text) => {
        const matches = matchesOf.get(text) ?? detectPii(text);
        if (matches.length === 0) return text;
        let out = '';
        let at = 0;
        for (const m of matches) {
          out +=
            text.slice(at, m.start) + replacement(values.get(`${m.type}\u0000${m.canonical}`)!);
          at = m.end;
        }
        return out + text.slice(at);
      });
    const masked = (vault: PiiReport['vault']): PiiProtection => ({
      request: replaceWith((v) => maskText(v.type)),
      session: PiiSession.disabled(),
      report: report(vault, 'masks'),
    });

    if (mode === 'mask') return masked('not_needed');
    // Two different values of this request whose suffixes collide (about
    // 1 in 2^40): the vault check only sees values already stored.
    const names = new Set([...values.values()].map((v) => v.name));
    if (names.size !== values.size) return masked('collision');

    let stored: Awaited<ReturnType<PiiVault['put']>>;
    try {
      stored = await this.vault.put(
        [...values.values()].map((v) => v.record),
        policy.piiTtlSeconds,
      );
    } catch (error) {
      // Fails closed (§8.2): without the vault the values are masked, never sent.
      this.logger.warn(
        { err: error, requestId: input.requestId, teamId },
        'PII vault unavailable: masking this request',
      );
      return masked('unavailable');
    }
    if (stored === 'collision') {
      this.logger.warn(
        { requestId: input.requestId, teamId },
        'PII token collision: masking this request',
      );
      return masked('collision');
    }

    const known = new Map([...values.values()].map((v) => [v.name, v.value]));
    return {
      request: replaceWith((v) => tokenText(v.name)),
      session: new PiiSession(restoring, restoring ? known : new Map(), lookup),
      report: report('stored', 'tokens'),
    };
  }

  /**
   * A restoring session over the vault alone, for the restore API (§8.2,
   * tokenize_only): every token is looked up in this team's scope.
   */
  vaultSession(teamId: string, scope: string): PiiSession {
    return new PiiSession(true, new Map(), this.lookupIn(teamId, scope));
  }

  /** Reads tokens of one team and scope: keys outside them cannot be asked for. */
  private lookupIn(teamId: string, scope: string) {
    return async (names: string[]) => {
      const keys = names.map((name) => vaultKey(teamId, scope, name));
      const found = await this.vault.get(keys);
      const byName = new Map<string, string>();
      names.forEach((name, i) => {
        const value = found.get(keys[i]!);
        if (value !== undefined) byName.set(name, value);
      });
      return byName;
    };
  }
}
