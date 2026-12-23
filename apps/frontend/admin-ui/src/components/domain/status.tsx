import {
  CheckCircle2,
  CircleDashed,
  CircleSlash,
  Clock,
  Loader2,
  ShieldAlert,
  XCircle,
  Zap,
} from 'lucide-react';
import type { LiveModel, RunStatus, TraceStatus } from '@/api/types';
import { Badge, type Tone } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';

/** Every trace status with a word a person understands, and an icon (never colour alone). */
export const TRACE_STATUS_META: Record<TraceStatus, { label: string; tone: Tone; hint: string }> = {
  success: { label: 'Success', tone: 'success', hint: 'Answered.' },
  client_error: {
    label: 'Bad request',
    tone: 'warning',
    hint: 'A 4xx from the request itself: validation, malformed JSON, unknown path.',
  },
  auth_error: { label: 'Auth error', tone: 'warning', hint: 'Refused with 401 or 403.' },
  rate_limited: {
    label: 'Rate limited',
    tone: 'warning',
    hint: '429: the key went over its own RPM.',
  },
  budget_exceeded: {
    label: 'Over budget',
    tone: 'warning',
    hint: '429: the team’s budget is spent.',
  },
  budget_unavailable: {
    label: 'Budget check failed',
    tone: 'danger',
    hint: '503: the budget store was unreachable and the team has a budget, so the call was refused (fail closed).',
  },
  providers_rate_limited: {
    label: 'Providers 429',
    tone: 'danger',
    hint: '429: every provider was at capacity.',
  },
  policy_blocked: { label: 'Blocked', tone: 'info', hint: '400: a guardrail blocked it.' },
  provider_failed: {
    label: 'Provider failed',
    tone: 'danger',
    hint: '502/503/504: no provider could serve it.',
  },
  client_aborted: {
    label: 'Aborted',
    tone: 'neutral',
    hint: 'The client went away before the response finished.',
  },
  server_error: { label: 'Server error', tone: 'danger', hint: '500: a gateway bug.' },
};

const STATUS_ICON: Record<Tone, typeof CheckCircle2> = {
  success: CheckCircle2,
  warning: ShieldAlert,
  danger: XCircle,
  info: CircleSlash,
  neutral: CircleDashed,
  primary: Zap,
};

/** `plain`: no focusable tooltip, for use inside a link or a button. */
export function TraceStatusBadge({
  status,
  code,
  plain,
}: {
  status: TraceStatus;
  code?: string | null;
  plain?: boolean;
}) {
  const meta = TRACE_STATUS_META[status] ?? {
    label: status,
    tone: 'neutral' as Tone,
    hint: '',
  };
  const Icon = STATUS_ICON[meta.tone];
  if (plain) {
    return (
      <Badge tone={meta.tone} icon={<Icon />} title={code ? `${meta.label}: ${code}` : meta.hint}>
        {meta.label}
      </Badge>
    );
  }
  return (
    <Tooltip content={code ? `${meta.hint} Code: ${code}` : meta.hint}>
      <span tabIndex={0} className="inline-flex rounded-md">
        <Badge tone={meta.tone} icon={<Icon />}>
          {meta.label}
        </Badge>
      </span>
    </Tooltip>
  );
}

export const BREAKER_META: Record<LiveModel['state'], { label: string; tone: Tone; hint: string }> =
  {
    closed: { label: 'Healthy', tone: 'success', hint: 'Breaker closed: traffic flows.' },
    half_open: {
      label: 'Probing',
      tone: 'warning',
      hint: 'Half-open: one trial request decides whether it reopens or closes.',
    },
    open: {
      label: 'Open',
      tone: 'danger',
      hint: 'Breaker open: the router skips this model until the cooldown ends.',
    },
  };

export function BreakerBadge({ state }: { state: LiveModel['state'] }) {
  const meta = BREAKER_META[state];
  const Icon = state === 'closed' ? CheckCircle2 : state === 'open' ? XCircle : Loader2;
  return (
    <Badge tone={meta.tone} icon={<Icon />} title={meta.hint}>
      {meta.label}
    </Badge>
  );
}

export function RunStatusBadge({ status }: { status: RunStatus }) {
  switch (status) {
    case 'queued':
      return (
        <Badge icon={<Clock />} tone="neutral">
          Queued
        </Badge>
      );
    case 'running':
      return (
        <Badge icon={<Loader2 className="animate-spin" />} tone="info">
          Running
        </Badge>
      );
    case 'succeeded':
      return (
        <Badge icon={<CheckCircle2 />} tone="success">
          Finished
        </Badge>
      );
    case 'failed':
      return (
        <Badge icon={<XCircle />} tone="danger">
          Failed
        </Badge>
      );
  }
}

export function TeamStatusBadge({ status }: { status: 'active' | 'suspended' }) {
  return status === 'active' ? (
    <Badge tone="success" icon={<CheckCircle2 />}>
      Active
    </Badge>
  ) : (
    <Badge tone="warning" icon={<CircleSlash />}>
      Suspended
    </Badge>
  );
}
