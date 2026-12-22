import { encodeUsageEvent } from '@tomato/core';
import { budgetStoreContract } from './budget-store.contract';
import { InMemoryBudgetStore } from './budget-store.memory';

budgetStoreContract('in-memory', (clock) => {
  const store = new InMemoryBudgetStore(() => clock.now);
  return { store, rawEvents: async () => store.events.map(encodeUsageEvent) };
});
