/**
 * The MCP server's only way into the platform: the control-plane API, with
 * the same roles, validation and audit as the console (§18).
 */
export type Auth =
  { kind: 'admin_token'; token: string } | { kind: 'user'; email: string; password: string };

export class ControlPlaneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ControlPlaneError';
  }
}

export interface ControlPlaneApi {
  get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
}

export class ControlPlaneClient implements ControlPlaneApi {
  /** The session cookie when signed in as a user ("name=value"). */
  private cookie: string | undefined;
  private signingIn: Promise<void> | undefined;

  constructor(
    private readonly baseUrl: string,
    private readonly auth: Auth,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return this.request<T>('GET', qs ? `${path}?${qs}` : path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    if (this.auth.kind === 'user' && !this.cookie) await this.signIn();
    const res = await this.send(method, path, body);
    // A user's session can expire: sign in again once.
    if (res.status === 401 && this.auth.kind === 'user' && !retried) {
      this.cookie = undefined;
      return this.request<T>(method, path, body, true);
    }
    return this.read<T>(res);
  }

  private send(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.auth.kind === 'admin_token') headers.authorization = `Bearer ${this.auth.token}`;
    else if (this.cookie) headers.cookie = this.cookie;
    // Every state change is JSON: the control plane refuses anything else from a cookie (CSRF).
    if (method !== 'GET') headers['content-type'] = 'application/json';
    return this.fetchImpl(`${this.baseUrl}/api${path}`, {
      method,
      headers,
      ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private signIn(): Promise<void> {
    // One sign-in for all the calls waiting on it.
    this.signingIn ??= (async () => {
      const { email, password } = this.auth as Extract<Auth, { kind: 'user' }>;
      const res = await this.send('POST', '/auth/login', { email, password });
      if (!res.ok) await this.read(res); // throws with the control plane's message
      const cookie = res.headers.getSetCookie().find((c) => /tomato_admin=/.test(c));
      if (!cookie)
        throw new ControlPlaneError(502, null, 'The control plane set no session cookie.');
      this.cookie = cookie.split(';')[0];
    })().finally(() => {
      this.signingIn = undefined;
    });
    return this.signingIn;
  }

  private async read<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const error = (json as { error?: { message?: string; code?: string | null } } | undefined)
        ?.error;
      throw new ControlPlaneError(
        res.status,
        error?.code ?? null,
        error?.message ?? `The control plane answered ${res.status}.`,
      );
    }
    return json as T;
  }
}
