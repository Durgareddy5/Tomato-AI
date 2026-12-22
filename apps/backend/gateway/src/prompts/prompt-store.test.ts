import { describe, expect, it, vi } from 'vitest';
import { PromptStore, type LabeledPrompt } from './prompt-store';

const labeled = (version: number, label = 'production'): LabeledPrompt => ({
  teamId: 'team-a',
  name: 'refund-assistant',
  label,
  versionId: `vid-${version}`,
  version,
  template: `v${version}`,
  variables: [],
  config: {},
});

describe('PromptStore', () => {
  it('resolves (team, name, label); another team never sees it', async () => {
    const store = new PromptStore(async () => [labeled(1), labeled(2, 'staging')]);
    await store.init();
    expect(store.resolve('team-a', 'refund-assistant', 'production')?.version).toBe(1);
    expect(store.resolve('team-a', 'refund-assistant', 'staging')?.version).toBe(2);
    expect(store.resolve('team-b', 'refund-assistant', 'production')).toBeUndefined();
    expect(store.resolve('team-a', 'other', 'production')).toBeUndefined();
  });

  it('a failed reload keeps the last good set', async () => {
    let fail = false;
    const store = new PromptStore(async () => {
      if (fail) throw new Error('postgres down');
      return [labeled(1)];
    });
    await store.init();
    fail = true;
    await expect(store.reload()).rejects.toThrow('postgres down');
    expect(store.resolve('team-a', 'refund-assistant', 'production')?.version).toBe(1);
  });

  it('a reload asked for during a reload reads again: a change committed mid-read is never missed', async () => {
    let current = 1;
    const reads: number[] = [];
    let release!: () => void;
    const store = new PromptStore(async () => {
      const snapshot = current; // what this read sees
      reads.push(snapshot);
      if (reads.length === 1) await new Promise<void>((r) => (release = r));
      return [labeled(snapshot)];
    });
    const first = store.reload();
    await vi.waitFor(() => expect(reads).toEqual([1]));
    current = 2; // the label moved after the first read began
    const second = store.reload(); // prompt.updated arrives
    release();
    await Promise.all([first, second]);
    expect(reads).toEqual([1, 2]);
    expect(store.resolve('team-a', 'refund-assistant', 'production')?.version).toBe(2);
  });

  it('many reloads during one read cost one more read, not many', async () => {
    let calls = 0;
    let release!: () => void;
    const store = new PromptStore(async () => {
      calls++;
      if (calls === 1) await new Promise<void>((r) => (release = r));
      return [];
    });
    const all = [store.reload()];
    await vi.waitFor(() => expect(calls).toBe(1));
    for (let i = 0; i < 5; i++) all.push(store.reload());
    release();
    await Promise.all(all);
    expect(calls).toBe(2);
  });

  it('start() refreshes on a timer (the safety net for a lost prompt.updated)', async () => {
    vi.useFakeTimers();
    try {
      let version = 1;
      const store = new PromptStore(async () => [labeled(version)], undefined, 60_000);
      await store.init();
      store.start();
      version = 3;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(store.resolve('team-a', 'refund-assistant', 'production')?.version).toBe(3);
      store.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
