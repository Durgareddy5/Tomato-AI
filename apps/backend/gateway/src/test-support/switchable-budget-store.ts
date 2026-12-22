import type {
  AdmitInput,
  AdmitResult,
  BudgetStore,
  ReserveInput,
  SettleInput,
} from '../billing/budget-store';

/** Wraps a store so a test can make it fail like Redis does when it is down. */
export class SwitchableBudgetStore implements BudgetStore {
  /** true = every call fails (as ioredis does with the connection closed). */
  down = false;
  /** Fail only from this operation on (e.g. Redis dies after admission). */
  downFrom: 'admit' | 'reserve' | 'settle' = 'admit';

  constructor(readonly inner: BudgetStore) {}

  private check(op: SwitchableBudgetStore['downFrom']) {
    const order = ['admit', 'reserve', 'settle'] as const;
    if (this.down && order.indexOf(op) >= order.indexOf(this.downFrom)) {
      throw new Error('Connection is closed.');
    }
  }

  async admit(input: AdmitInput): Promise<AdmitResult> {
    this.check('admit');
    return this.inner.admit(input);
  }
  async reserve(input: ReserveInput): Promise<boolean> {
    this.check('reserve');
    return this.inner.reserve(input);
  }
  async settle(input: SettleInput): Promise<boolean> {
    this.check('settle');
    return this.inner.settle(input);
  }
}
