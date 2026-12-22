/** What one gateway call returned, as far as the runner needs it. */
export interface GatewayReply {
  status: number;
  /** The gateway's x-tomato-request-id: the trace and the ledger rows join on it. */
  requestId: string | null;
  /** Retry-After, in ms, when the gateway sent one. */
  retryAfterMs: number | null;
  body: unknown;
  latencyMs: number;
}

export interface GatewayCall {
  body: Record<string, unknown>;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface Gateway {
  chat(call: GatewayCall): Promise<GatewayReply>;
}

/** POST /v1/chat/completions on the real gateway, with the eval team's key. */
export class HttpGateway implements Gateway {
  constructor(private readonly o: { baseUrl: string; apiKey: string; timeoutMs: number }) {}

  async chat(call: GatewayCall): Promise<GatewayReply> {
    const started = performance.now();
    const res = await fetch(new URL('/v1/chat/completions', this.o.baseUrl), {
      method: 'POST',
      headers: {
        ...call.headers,
        authorization: `Bearer ${this.o.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(call.body),
      signal: AbortSignal.any([call.signal, AbortSignal.timeout(this.o.timeoutMs)]),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON (a proxy's HTML error page): kept as text for the error message.
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    return {
      status: res.status,
      requestId: res.headers.get('x-tomato-request-id'),
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
      body,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
