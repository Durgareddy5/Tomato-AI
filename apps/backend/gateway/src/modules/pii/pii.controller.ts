import type { Request, Response } from 'express';
import type { PiiGuard } from '../../guardrails/pii/pii-guard';
import { vaultScope } from '../../guardrails/pii/pii-guard';
import { validateRestoreBody } from './pii.validator';

/**
 * Gives a team back the values behind its own tokens (§8.2): the
 * "authorized API call" of pii_mode tokenize_only. The key decides the
 * team, so another team's tokens are unreachable; tokens that are unknown,
 * expired or from another scope stay as they are. Every value given back is
 * audited (team, scope, type; never the value) through this request's trace.
 */
export class PiiController {
  constructor(private readonly guard: PiiGuard) {}

  restore = async (req: Request, res: Response): Promise<void> => {
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before PiiController');
    const body = validateRestoreBody(req.body);
    const scope = vaultScope(
      body.session_id !== undefined
        ? { sessionId: body.session_id, requestId: '' }
        : { requestId: body.request_id! },
    );
    const session = this.guard.vaultSession(auth.teamId, scope);
    req.ctx.outcome.guardrails = {
      pii: {
        mode: auth.guardrails.piiMode,
        found: {},
        vault: 'not_needed',
        applied: 'none',
        scope,
        restored: session.restored,
      },
    };
    const t = performance.now();
    const text = await session.restore(body.text);
    req.ctx.timings.restore = performance.now() - t;
    res.json({ text, restored: session.restoredTotal });
  };
}
