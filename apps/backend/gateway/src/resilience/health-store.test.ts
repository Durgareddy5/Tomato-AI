import { InMemoryHealthStore } from './breaker-store';
import { healthStoreContract } from './health-store.contract';

healthStoreContract('in-memory', (clock) => new InMemoryHealthStore(() => clock.now));
