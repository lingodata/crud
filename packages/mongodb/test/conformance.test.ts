import { assert, harness } from "../../../test-support/harness.ts";
import { defineProviderConformance, providerConfigOf, runProviderConformance, vectorFiles } from "@crud-api/conformance";
import type { ProviderConfig } from "@crud-api/conformance";
import { MONGO_NATIVE_TAGS } from "../src/index.ts";
import { mongoProviderFor, SKIP_REASONS, skipReasonOf, type KitEnv } from "./kit-config.ts";
import { cleanup, connect, dropDatabases, skipReason } from "./support.ts";

// The provider conformance kit (design 10.4) against MongoDB: every engine, native storage and engine-only sequence
// case and every harness check, one fresh provider on a fresh database per case (D201). Run it once with the
// standalone URL and once with the replica set URL.

const { test } = harness(import.meta.url);

/** The kit's reason when the factory returned null: the case's key in `SKIP_REASONS` says why. */
const CANNOT_HONOUR = /^provider cannot honour configuration( \(system storage\))?$/;

/** The kit's reason for a case needing ECSON tags the provider does not declare (D124 subset requirement). */
const UNMET_TAGS = /^unmet requirements: nativeTypesIncluding: requested at least (\[[^\]]*\]), the provider declares /;

/**
 * The `SKIP_REASONS` key of a skipped case (D201): the factory's reason for a configuration MongoDB cannot honour, or
 * `nativeTypesIncluding` when the case needs a tag MongoDB has no type for; undefined for any other skip.
 */
function skipKey(reason: string, config: ProviderConfig, env: KitEnv): string | undefined {
  if (CANNOT_HONOUR.test(reason)) return skipReasonOf(config, env);
  const tags = UNMET_TAGS.exec(reason)?.[1];
  if (tags !== undefined && (JSON.parse(tags) as string[]).some((tag) => !MONGO_NATIVE_TAGS.has(tag))) return "nativeTypesIncluding";
  return undefined;
}

if (skipReason !== undefined) {
  test.skip(`mongodb kit (${skipReason})`, () => {});
} else {
  let shared: Promise<KitEnv> | undefined;
  /** The shared client, and whether its deployment has transactions (D197), read once with `hello`. */
  const env = (): Promise<KitEnv> =>
    (shared ??= (async () => {
      const client = await connect();
      const hello = await client.db("admin").command({ hello: 1 });
      return { client, transactionsAvailable: typeof hello.setName === "string" || hello.msg === "isdbgrid" };
    })());
  const createProvider = async (config: ProviderConfig) => mongoProviderFor(config, await env());

  // One test per case; the kit has no teardown hook, so each test drops the databases its providers created.
  defineProviderConformance({ createProvider }, (name, fn) =>
    test(`mongodb kit > ${name}`, async () => {
      try {
        await fn();
      } finally {
        await dropDatabases((await env()).client);
      }
    }),
  );

  test("mongodb kit: no case fails, and every skipped case is a configuration MongoDB cannot honour (D201)", async () => {
    const current = await env();
    let previous: ProviderConfig | undefined;
    const report = await runProviderConformance({
      // The kit calls the factory once per case, twice with the same config for a separate system storage (D140):
      // a new config is a new case, so the databases of the case before are dropped then.
      createProvider: async (config) => {
        if (config !== previous) await dropDatabases(current.client);
        previous = config;
        return mongoProviderFor(config, current);
      },
    });
    await dropDatabases(current.client);
    const counts = new Map<string, number>();
    for (const outcome of report.outcomes.filter((o) => o.status === "skipped")) {
      const where = `${outcome.file} > ${outcome.name}`;
      const cases = vectorFiles.find((f) => f.file === outcome.file)?.cases.filter((c) => c.name === outcome.name) ?? [];
      assert.ok(cases.length > 0, `${where}: no such case`);
      for (const testCase of cases) {
        const key = skipKey(outcome.reason ?? "", providerConfigOf(testCase), current);
        assert.ok(key !== undefined && Object.hasOwn(SKIP_REASONS, key), `${where}: skipped for a reason SKIP_REASONS does not explain: ${outcome.reason}`);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const topology = current.transactionsAvailable ? "replica set" : "standalone";
    console.log(`mongodb kit (${topology}): ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
    for (const [key, count] of [...counts].sort()) console.log(`  skipped ${count}: ${SKIP_REASONS[key]}`);
    const failed = report.outcomes.filter((o) => o.status === "failed").map((o) => `${o.file} > ${o.name}: ${o.reason}`);
    assert.deepEqual(failed, []);
  });

  // Deno's node:test has no `after`: the last test drops what is left and closes the shared client.
  test("mongodb kit: cleanup", async () => {
    await cleanup((await env()).client);
  });
}
