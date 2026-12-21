import type * as bt from 'bun:test';

declare global {
  const describe: typeof bt.describe;
  const it: typeof bt.it;
  const test: typeof bt.test;
  const expect: typeof bt.expect;
  const beforeEach: typeof bt.beforeEach;
  const afterEach: typeof bt.afterEach;
  const jest: typeof bt.jest & {
    mock(path: string, factory?: () => unknown): void;
    runAllTimersAsync(): Promise<void>;
  };
  namespace jest {
    type Mock<T extends (...args: any[]) => any = (...args: any[]) => any> =
      bt.Mock<T>;
    type MockedFunction<T extends (...args: any[]) => any> = bt.Mock<T>;
  }
}
