import { budgetStoreContract } from './budget-store.contract';
import { InMemoryBudgetStore } from './budget-store.memory';

budgetStoreContract('in-memory', (clock) => new InMemoryBudgetStore(() => clock.now));
