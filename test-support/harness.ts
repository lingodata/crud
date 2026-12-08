// Runs the same test files under Bun (bun:test) and Node/Deno (node:test).
// Usage: `const { describe, test } = harness(import.meta.url);`
import nodeAssert from 'node:assert/strict';

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
type SuiteFn = (name: string, fn: () => void) => void;
interface Harness {
  describe: SuiteFn;
  test: TestFn & { skip: TestFn };
}

type BunGlobal = { jest(path: string): Harness };
const bun = (globalThis as { Bun?: BunGlobal }).Bun;
const nodeTest = bun === undefined ? ((await import('node:test')) as unknown as Harness) : undefined;

/** Test functions bound to the calling test file (Bun registers tests per file). */
export function harness(fileUrl: string): Harness {
  if (bun !== undefined) {
    const { describe, test } = bun.jest(new URL(fileUrl).pathname);
    return { describe, test };
  }
  return { describe: (nodeTest as Harness).describe, test: (nodeTest as Harness).test };
}

export const assert: typeof nodeAssert = nodeAssert;
