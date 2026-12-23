import { Activity, Eye, EyeOff, GitBranch, ShieldCheck, Wallet } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, errorMessage } from '@/api/client';
import { Logo, LogoMark } from '@/components/layout/logo';
import { ThemeToggle } from '@/components/layout/user-menu';
import { Button } from '@/components/ui/button';
import { Callout } from '@/components/ui/feedback';
import { Field, Input } from '@/components/ui/input';
import { useLogin } from './useMe';

/**
 * The seeded test logins (scripts/seed-console-users.ts). Dev builds only:
 * a production bundle never names them.
 */
const DEMO_LOGINS = import.meta.env.DEV
  ? [
      { email: 'admin@tomato.demo', role: 'Platform admin', who: 'Ananya Rao' },
      { email: 'owner@checkout.tomato.demo', role: 'Owner · checkout', who: 'Vikram Mehta' },
      { email: 'viewer@checkout.tomato.demo', role: 'Viewer · 2 teams', who: 'Neha Kapoor' },
    ]
  : [];

const HIGHLIGHTS = [
  { icon: Activity, title: 'Every request, traced', text: 'Latency, fallbacks and cost per call.' },
  {
    icon: GitBranch,
    title: 'Routing you control',
    text: 'Per-team models, fallbacks and timeouts.',
  },
  { icon: Wallet, title: 'Spend in rupees', text: 'Budgets enforced before the call is made.' },
  {
    icon: ShieldCheck,
    title: 'Guardrails by default',
    text: 'PII, blocked topics, schema checks.',
  },
];

export function LoginPage() {
  const login = useLogin();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);

  useEffect(() => {
    document.title = 'Sign in · Tomato Console';
  }, []);

  const from = (location.state as { from?: string } | null)?.from;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate(
      { email: email.trim(), password },
      { onSuccess: () => navigate(from && from !== '/login' ? from : '/', { replace: true }) },
    );
  };

  const error = login.error;
  const message =
    error instanceof ApiError && error.status === 401
      ? 'That email and password don’t match an account.'
      : error instanceof ApiError && error.status === 429
        ? 'Too many attempts. Wait a minute, then try again.'
        : error
          ? errorMessage(error)
          : null;

  return (
    <div className="grid min-h-dvh bg-background lg:grid-cols-[1fr_minmax(0,34rem)]">
      {/* The brand panel: wide screens only. */}
      <aside className="relative hidden overflow-hidden bg-zinc-950 text-zinc-100 lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-40 -left-40 size-[36rem] rounded-full bg-[#e5484d] opacity-20 blur-3xl"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute right-0 bottom-0 size-[28rem] translate-x-1/3 translate-y-1/3 rounded-full bg-[#30a46c] opacity-10 blur-3xl"
        />
        <div className="relative flex items-center gap-2.5">
          <LogoMark />
          <span className="text-sm font-semibold tracking-tight">Tomato AI Platform</span>
        </div>
        <div className="relative max-w-lg">
          <h1 className="text-4xl leading-tight font-semibold tracking-tight">
            One gateway for every model your teams ship on.
          </h1>
          <p className="mt-4 text-base text-zinc-400">
            See traffic, cost and failures across 40 teams, and change routing, budgets and
            guardrails without a deploy.
          </p>
          <ul className="mt-10 grid grid-cols-2 gap-x-8 gap-y-6">
            {HIGHLIGHTS.map((h) => (
              <li key={h.title} className="flex gap-3">
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-white/5 ring-1 ring-white/10">
                  <h.icon className="size-4 text-zinc-300" />
                </span>
                <span>
                  <span className="block text-sm font-medium">{h.title}</span>
                  <span className="block text-[13px] text-zinc-400">{h.text}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs text-zinc-500">Internal tool · access is logged</p>
      </aside>

      <main className="flex flex-col px-5 py-6 sm:px-10">
        <div className="flex items-center justify-between">
          <span className="lg:invisible">
            <Logo />
          </span>
          <ThemeToggle />
        </div>
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">
          <h2 className="text-2xl font-semibold tracking-tight">Sign in</h2>
          <p className="mt-1.5 text-sm text-muted">Use your work account to open the console.</p>

          <form onSubmit={submit} className="mt-8 flex flex-col gap-4" noValidate>
            {message && <Callout tone="danger">{message}</Callout>}
            <Field label="Email">
              {(p) => (
                <Input
                  {...p}
                  type="email"
                  autoComplete="username"
                  inputMode="email"
                  autoFocus
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@company.com"
                />
              )}
            </Field>
            <Field label="Password">
              {(p) => (
                <div className="relative">
                  <Input
                    {...p}
                    type={show ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShow((s) => !s)}
                    aria-label={show ? 'Hide password' : 'Show password'}
                    aria-pressed={show}
                    className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-subtle hover:text-foreground"
                  >
                    {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              )}
            </Field>
            <Button
              type="submit"
              variant="primary"
              className="mt-2 w-full"
              loading={login.isPending}
              disabled={!email.trim() || !password}
            >
              Sign in
            </Button>
          </form>

          {DEMO_LOGINS.length > 0 && (
            <div className="mt-10">
              <p className="text-xs font-medium tracking-wide text-subtle uppercase">
                Test logins (development)
              </p>
              <p className="mt-1 text-xs text-muted">
                Fills the email; the password is CONSOLE_DEMO_PASSWORD (default{' '}
                <code className="font-mono">tomato-demo</code>).
              </p>
              <ul className="mt-3 flex flex-col gap-2">
                {DEMO_LOGINS.map((d) => (
                  <li key={d.email}>
                    <button
                      type="button"
                      onClick={() => {
                        setEmail(d.email);
                        login.reset();
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left shadow-card transition-colors hover:border-border-strong"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-medium">{d.who}</span>
                        <span className="block truncate text-xs text-muted">{d.email}</span>
                      </span>
                      <span className="shrink-0 text-xs text-subtle">{d.role}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
