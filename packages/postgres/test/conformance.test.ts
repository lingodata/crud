import { assert, harness } from "../../../test-support/harness.ts";
import { defineProviderConformance, runProviderConformance, vectorFiles } from "@crud-api/conformance";
import type { ProviderConfig, VectorCase } from "@crud-api/conformance";
import { POSTGRES_NATIVE_TAGS } from "../src/index.ts";
import { NON_ATOMIC, NULL_IS_PRESENT, postgresProviderFor, SKIP_REASONS, type KitEnv } from "./kit-config.ts";
import { cleanup, dropSchemas, pool, skipReason } from "./support.ts";

// The provider conformance kit (design 10.4) against PostgreSQL: every engine, native storage and engine-only
// sequence case and every harness check, one fresh provider on a fresh schema per case, its tables provisioned from
// the case (D244).

const { test, timedTest } = harness(import.meta.url);

/** One case: far above the slowest seen, below a hung server. */
const CASE_TIMEOUT = 60_000;
/** The whole kit in one report. */
const RUN_TIMEOUT = 30 * 60_000;
/** The cleanup waits for a run abandoned at RUN_TIMEOUT to settle, so it has longer. */
const CLEANUP_TIMEOUT = RUN_TIMEOUT + 5 * 60_000;

/** The kit's reason when the factory returned null: `env.skips` says why. */
const CANNOT_HONOUR = /^provider cannot honour configuration( \(system storage\))?$/;

/** The kit's reason for a case needing ECSON tags the provider does not declare (D124 subset requirement). */
const UNMET_TAGS = /^unmet requirements: nativeTypesIncluding: requested at least (\[[^\]]*\]), the provider declares /;

/**
 * The `SKIP_REASONS` key of a skipped case (D244): the factory's reason for a configuration or content PostgreSQL
 * cannot honour, or `nativeTypesIncluding` when the case needs a tag PostgreSQL has no column type for; undefined for
 * any other skip.
 */
function skipKey(reason: string, testCase: VectorCase | undefined, env: KitEnv): string | undefined {
  if (CANNOT_HONOUR.test(reason)) return testCase === undefined ? undefined : env.skips.get(testCase);
  const tags = UNMET_TAGS.exec(reason)?.[1];
  if (tags !== undefined && (JSON.parse(tags) as string[]).some((tag) => !POSTGRES_NATIVE_TAGS.has(tag))) return "nativeTypesIncluding";
  return undefined;
}

test("postgres kit: the cases skipped by name exist, once each (nullIsPresent, atomicCollection)", () => {
  const names = vectorFiles.flatMap((f) => f.cases.map((c) => c.name));
  for (const name of [...NULL_IS_PRESENT.keys(), ...NON_ATOMIC]) assert.equal(names.filter((n) => n === name).length, 1, name);
});

if (skipReason !== undefined) {
  test.skip(`postgres kit (${skipReason})`, () => {});
} else {
  const env: KitEnv = { pool: pool(), skips: new Map() };
  const createProvider = (config: ProviderConfig, testCase: VectorCase) => postgresProviderFor(config, testCase, env);
  /**
   * The work started by the tests, settled or not: a runner that gives up on a test (a timeout) goes on to the next one
   * while the abandoned work still uses the pool, so `cleanup` waits for all of it before closing.
   */
  const inFlight = new Set<Promise<unknown>>();
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    inFlight.add(work);
    void work.then(
      () => inFlight.delete(work),
      () => inFlight.delete(work),
    );
    return work;
  };

  // One test per case; the kit has no teardown hook, so each test drops the schemas its providers created. A failed
  // drop never hides the case's own failure.
  defineProviderConformance({ createProvider, absentReadsAsNull: true }, (name, fn) =>
    timedTest(`postgres kit > ${name}`, CASE_TIMEOUT, () =>
      tracked(
        (async () => {
          let failure: { error: unknown } | undefined;
          try {
            await fn();
          } catch (error) {
            failure = { error };
          }
          try {
            await dropSchemas(env.pool);
          } catch (error) {
            if (failure === undefined) throw error;
          }
          if (failure !== undefined) throw failure.error;
        })(),
      ),
    ),
  );

  timedTest("postgres kit: no case fails, and every skipped case is a configuration or content PostgreSQL cannot honour (D244)", RUN_TIMEOUT, () => tracked(report()));

  /** The report test's work: the whole run, then its checks (tracked as one, so `cleanup` waits for the last drop). */
  async function report(): Promise<void> {
    let previous: VectorCase | undefined;
    const cases = new Map<string, VectorCase>();
    const report = await runProviderConformance({
      // The kit calls the factory once per case, twice for a separate system storage (D140): a new case drops the
      // schemas of the case before.
      createProvider: async (config, testCase) => {
        if (testCase !== previous) await dropSchemas(env.pool);
        previous = testCase;
        if (testCase.op === "check") cases.set(`checks > ${testCase.name}`, testCase);
        return postgresProviderFor(config, testCase, env);
      },
      absentReadsAsNull: true,
    });
    await dropSchemas(env.pool);
    const counts = new Map<string, number>();
    for (const outcome of report.outcomes.filter((o) => o.status === "skipped")) {
      const where = `${outcome.file} > ${outcome.name}`;
      const found = outcome.file === "checks" ? [cases.get(where)] : (vectorFiles.find((f) => f.file === outcome.file)?.cases.filter((c) => c.name === outcome.name) ?? []);
      assert.ok(found.length > 0, `${where}: no such case`);
      for (const testCase of found) {
        const key = skipKey(outcome.reason ?? "", testCase, env);
        assert.ok(key !== undefined && Object.hasOwn(SKIP_REASONS, key), `${where}: skipped for a reason SKIP_REASONS does not explain: ${outcome.reason}`);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    console.log(`postgres kit: ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
    for (const [key, count] of [...counts].sort()) console.log(`  skipped ${count} (${key}): ${SKIP_REASONS[key]}`);
    const failed = report.outcomes.filter((o) => o.status === "failed").map((o) => `${o.file} > ${o.name}: ${o.reason}`);
    assert.deepEqual(failed, []);
  }

  // Deno's node:test has no `after`: the last test waits for every test's work, drops what is left and ends the
  // shared pool. A run filtered by test name that leaves this test out leaves the pool open (as the other test files).
  timedTest("postgres kit: cleanup", CLEANUP_TIMEOUT, async () => {
    await Promise.allSettled([...inFlight]);
    await cleanup(env.pool);
  });
}
