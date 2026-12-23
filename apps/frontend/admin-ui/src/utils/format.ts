/**
 * Display formatting. Money arrives as exact decimal strings; it becomes a
 * float only here, for display, never for arithmetic that is sent back.
 */

const INR = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * ₹ with Indian digit grouping. Free-tier calls cost fractions of a paisa,
 * so small amounts keep 2 significant digits instead of showing ₹0.00.
 */
export function formatInr(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '₹0';
  const abs = Math.abs(n);
  if (abs < 0.01) {
    return `${n < 0 ? '−' : ''}₹${abs.toPrecision(2).replace(/\.?0+$/, '')}`;
  }
  return INR.format(n);
}

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const PLAIN = new Intl.NumberFormat('en-IN');

/** 12.4K above ten thousand, digits below. */
export function formatCount(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  return Math.abs(n) >= 10_000 ? COMPACT.format(n) : PLAIN.format(n);
}

/** 812 ms, 1.94 s, 2 m 05 s. */
export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value < 1) return `${value.toFixed(2)} ms`;
  if (value < 1_000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)} s`;
  const m = Math.floor(value / 60_000);
  const s = Math.round((value % 60_000) / 1_000);
  return `${m} m ${String(s).padStart(2, '0')} s`;
}

/** A 0..1 ratio as a percentage; null (nothing to divide) is a dash, never 0%. */
export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  const pct = ratio * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return `${pct.toFixed(pct === 0 || pct === 100 ? 0 : digits)}%`;
}

const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const TIME = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const SHORT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export const formatDateTime = (iso: string | null | undefined) =>
  iso ? DATE_TIME.format(new Date(iso)) : '—';
export const formatTime = (iso: string | null | undefined) =>
  iso ? TIME.format(new Date(iso)) : '—';
export const formatShort = (iso: string | null | undefined) =>
  iso ? SHORT.format(new Date(iso)) : '—';

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

/** "3 minutes ago"; exact time goes in a title/tooltip beside it. */
export function formatRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const diff = (new Date(iso).getTime() - now) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return 'just now';
  if (abs < 3_600) return RELATIVE.format(Math.round(diff / 60), 'minute');
  if (abs < 86_400) return RELATIVE.format(Math.round(diff / 3_600), 'hour');
  if (abs < 30 * 86_400) return RELATIVE.format(Math.round(diff / 86_400), 'day');
  return formatShort(iso);
}

/** Middle-truncated ids: req_01JF…9K2Q. */
export function shortId(id: string | null | undefined, head = 8, tail = 4): string {
  if (!id) return '—';
  return id.length <= head + tail + 1 ? id : `${id.slice(0, head)}…${id.slice(-tail)}`;
}

/** Initials for an avatar: "Ananya Rao" → "AR". */
export function initials(name: string | null | undefined): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  return (
    (parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')
  ).toUpperCase();
}

/** USD per 1M tokens → ₹ per 1M tokens, for display. */
export function usdToInr(usd: string, rate: string): number {
  return Number(usd) * Number(rate);
}

export const pluralize = (n: number, one: string, many = `${one}s`) =>
  `${formatCount(n)} ${n === 1 ? one : many}`;
