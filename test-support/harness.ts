import nodeAssert from 'node:assert/strict';

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
/**
 * A test with its own timeout in milliseconds (Bun's default is 5 s; node:test and Deno have none). Deno's node:test
 * ignores the `timeout` option, so there the test runs without one (D214).
 */
type TimedTestFn = (name: string, timeout: number, fn: () => void | Promise<void>) => void;
type SuiteFn = (name: string, fn: () => void) => void;
interface Harness {
  describe: SuiteFn;
  test: TestFn & { skip: TestFn };
  timedTest: TimedTestFn;
}

type BunTest = TestFn & { skip: TestFn } & ((name: string, fn: () => void | Promise<void>, timeout: number) => void);
type BunGlobal = { jest(path: string): { describe: SuiteFn; test: BunTest } };
type NodeTest = TestFn & { skip: TestFn } & ((name: string, options: { timeout: number }, fn: () => void | Promise<void>) => void);
const bun = (globalThis as { Bun?: BunGlobal }).Bun;
const nodeTest = bun === undefined ? ((await import('node:test')) as unknown as { describe: SuiteFn; test: NodeTest }) : undefined;

/** Test functions bound to the calling test file (Bun registers tests per file). */
export function harness(fileUrl: string): Harness {
  if (bun !== undefined) {
    const { describe, test } = bun.jest(new URL(fileUrl).pathname);
    return { describe, test, timedTest: (name, timeout, fn) => test(name, fn, timeout) };
  }
  const { describe, test } = nodeTest as { describe: SuiteFn; test: NodeTest };
  return { describe, test, timedTest: (name, timeout, fn) => test(name, { timeout }, fn) };
}

export const assert: typeof nodeAssert = nodeAssert;
