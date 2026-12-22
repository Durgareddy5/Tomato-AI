import { describe, expect, it } from 'vitest';
import { PreviewSampler, type SampledFields } from './preview-sampler';

const ok: SampledFields = {
  status: 'success',
  fallback: false,
  provider: 'groq',
  model: 'm',
  stream: false,
  providerMs: 100,
};

describe('PreviewSampler (§10.5)', () => {
  const never = () => 0.99; // the random share never picks
  const p95 = (_m: unknown, kind: 'ttft' | 'total') => (kind === 'total' ? 500 : 50);

  it('always keeps errors, fallbacks and slow requests', () => {
    const s = new PreviewSampler({ p95, random: never });
    expect(s.keep({ ...ok, status: 'provider_failed' })).toBe(true);
    expect(s.keep({ ...ok, status: 'policy_blocked' })).toBe(true);
    expect(s.keep({ ...ok, fallback: true })).toBe(true);
    expect(s.keep({ ...ok, providerMs: 501 })).toBe(true); // above the total p95
    expect(s.keep({ ...ok, stream: true, providerMs: 51 })).toBe(true); // above the ttft p95
  });

  it('keeps the random share of the rest, and nothing else', () => {
    expect(new PreviewSampler({ p95, random: never }).keep(ok)).toBe(false);
    expect(new PreviewSampler({ p95, random: () => 0.05 }).keep(ok)).toBe(true); // < 0.1
    expect(new PreviewSampler({ p95, rate: 0, random: () => 0 }).keep(ok)).toBe(false);
  });

  it('an unknown p95 (no samples yet) is not "slow"', () => {
    expect(
      new PreviewSampler({ p95: () => undefined, random: never }).keep({ ...ok, providerMs: 1e6 }),
    ).toBe(false);
  });
});
