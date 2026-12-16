import { assert, harness } from "../../../test-support/harness.ts";
import { defineProviderConformance, runProviderConformance, vectorFiles } from "@crud-api/conformance";
import type { ProviderConfig, VectorCase, VectorFile } from "@crud-api/conformance";
import { NOTION_NATIVE_TAGS } from "../src/index.ts";
import { EMPTY_IS_PRESENT, notionProviderFor, SKIP_REASONS, trashCasePages, type KitEnv } from "./kit-config.ts";
import { cleanup, client, runPage, skipReason } from "./support.ts";

// The conformance kit against real Notion (D294). Every case costs requests of a shared budget (D293), so the default
// run is a smoke subset: the first case of each rule code (a few dozen cases); NOTION_KIT=full runs every case (about
// an hour at the live rate; manual dispatch and releases). One pass by default (the report, which checks every skip
// reason); NOTION_KIT_CASES=1 registers one test per case as well. Everything goes under one run page, each case under
// a page of its own, trashed after the case.

const { test, timedTest } = harness(import.meta.url);

/** One case: far above the slowest seen, below a hung connection. */
const CASE_TIMEOUT = 120_000;
/** The whole kit in one report. */
const RUN_TIMEOUT = 90 * 60_000;
/** The cleanup waits for a run abandoned at RUN_TIMEOUT to settle, so it has longer. */
const CLEANUP_TIMEOUT = RUN_TIMEOUT + 5 * 60_000;

/** The kit's reason when the factory returned null: `env.skips` says why. */
const CANNOT_HONOUR = /^provider cannot honour configuration( \(system storage\))?$/;

/** The kit's reason for a case needing ECSON tags the provider does not declare (D124 subset requirement). */
const UNMET_TAGS = /^unmet requirements: nativeTypesIncluding: requested at least (\[[^\]]*\]), the provider declares /;

/**
 * D302 to D304: a case expecting success that failed only because Notion cannot run its filter (or its sort) exactly.
 * The provider fails such a query UNSUPPORTED instead of answering in memory (D287), so the case is reported skipped,
 * under the `SKIP_REASONS` key this gives; a case expecting another error that got UNSUPPORTED stays a failure.
 */
function unsupportedKey(reason: string): "filter" | "sort" | undefined {
  const rule = /^expected success, got UNSUPPORTED \(rule ([A-Z_]+)\): (.*)/s.exec(reason);
  if (rule === null) return undefined;
  if (rule[1] === "SEARCH_QUERY_UNQUERY" || (rule[1] === "PROVIDER_EXACT_OR_FAIL" && /filters on a system Collection/.test(rule[2] as string))) return "filter";
  if (rule[1] === "SORTING_TYPES") return "sort";
  return undefined;
}

/** Whether this run is the full kit (`NOTION_KIT=full`) or the smoke subset. */
const FULL = process.env.NOTION_KIT === "full";
/** Each case's start on stderr, with the requests so far (`NOTION_KIT_TRACE=1`): to find a slow or hung case. */
const TRACE = process.env.NOTION_KIT_TRACE === "1";
/** One test per case too (`NOTION_KIT_CASES=1`): a second pass over the cases, for a failure's own test; off by default (D293: budget). */
const PER_CASE = process.env.NOTION_KIT_CASES === "1";

/**
 * `NOTION_KIT_TRACE`: a `fetch` for the cases' providers that logs each request and its status on stderr, and a
 * watchdog that names the requests still open when none started for a minute (a run once hung for an hour, 0% CPU,
 * and could not be reproduced: the next one says where).
 */
function tracedFetch(): typeof fetch {
  const open = new Map<number, string>();
  let last = Date.now();
  let next = 0;
  setInterval(() => {
    if (Date.now() - last >= 60_000) console.error(`[kit ${new Date().toISOString()}] no request for ${Math.round((Date.now() - last) / 1000)} s; open: ${JSON.stringify([...open.values()])}`);
  }, 60_000).unref();
  return async (input, init) => {
    const id = next++;
    const request = `${new Date().toISOString()} ${init?.method ?? "GET"} ${String(input).replace(/^https?:\/\/[^/]+/, "")}`;
    open.set(id, request);
    last = Date.now();
    try {
      const response = await fetch(input, init);
      console.error(`  ${request} -> ${response.status}`);
      return response;
    } catch (error) {
      console.error(`  ${request} -> ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      open.delete(id);
    }
  };
}

/** The smoke subset: the first case of each rule code, in vector order (`rule`, then `error.rule`). */
function smokeFilter(): (testCase: VectorCase, file: VectorFile) => boolean {
  const seen = new Set<string>();
  const kept = new Set<VectorCase>();
  for (const file of vectorFiles) {
    for (const testCase of file.cases) {
      const rules = [...(Array.isArray(testCase.rule) ? testCase.rule : [testCase.rule]), ...(testCase.error?.rule === undefined ? [] : [testCase.error.rule])];
      if (rules.some((rule) => !seen.has(rule))) {
        for (const rule of rules) seen.add(rule);
        kept.add(testCase);
      }
    }
  }
  return (testCase) => testCase.op === "check" || kept.has(testCase);
}

const filter = FULL ? undefined : smokeFilter();

/**
 * The `SKIP_REASONS` key of a skipped case (D294): the factory's reason for a configuration or content Notion cannot
 * honour, or `nativeTypesIncluding` when the case needs a tag Notion has no property type for; undefined for any other skip.
 */
function skipKey(reason: string, testCase: VectorCase | undefined, env: KitEnv): string | undefined {
  if (reason.startsWith("assignedIds: ")) return "assignedIds";
  if (CANNOT_HONOUR.test(reason)) return testCase === undefined ? undefined : env.skips.get(testCase);
  const tags = UNMET_TAGS.exec(reason)?.[1];
  if (tags !== undefined && (JSON.parse(tags) as string[]).some((tag) => !NOTION_NATIVE_TAGS.has(tag))) return "nativeTypesIncluding";
  return undefined;
}

test("notion kit: the cases skipped by name exist, once each (emptyIsPresent)", () => {
  const names = vectorFiles.flatMap((f) => f.cases.map((c) => c.name));
  for (const name of EMPTY_IS_PRESENT.keys()) assert.equal(names.filter((n) => n === name).length, 1, name);
});

if (skipReason !== undefined) {
  test.skip(`notion kit (${skipReason})`, () => {});
} else {
  let shared: Promise<KitEnv> | undefined;
  /** The shared client and the run page, made once. */
  const env = (): Promise<KitEnv> =>
    (shared ??= (async () => {
      const on = client();
      const page = await runPage(on, FULL ? "kit-full" : "kit-smoke");
      return {
        client: on,
        runPageId: page.id,
        skips: new Map(),
        casePages: new Set(),
        ...(TRACE ? { fetch: tracedFetch() } : {}),
      };
    })());
  const createProvider = async (config: ProviderConfig, testCase: VectorCase) => notionProviderFor(config, testCase, await env());
  /**
   * The work started by the tests, settled or not: a runner that gives up on a test (a timeout) goes on to the next one
   * while the abandoned work still uses the client, so `cleanup` waits for all of it before trashing the run page.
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

  if (PER_CASE)
    defineProviderConformance({ createProvider, assignedIds: true, ...(filter === undefined ? {} : { filter }) }, (name, fn) =>
      timedTest(`notion kit > ${name}`, CASE_TIMEOUT, () =>
        tracked(
          (async () => {
            let failure: { error: unknown } | undefined;
            try {
              await fn();
            } catch (error) {
              const key = unsupportedKey(error instanceof Error ? error.message : String(error));
              // The kit's own convention for a skipped case (D90): the test passes and says why.
              if (key !== undefined) console.log(`skipped (${key}): ${error instanceof Error ? error.message : String(error)}`);
              else failure = { error };
            }
            try {
              await trashCasePages(await env());
            } catch (error) {
              if (failure === undefined) throw error;
            }
            if (failure !== undefined) throw failure.error;
          })(),
        ),
      ),
    );

  timedTest(`notion kit (${FULL ? "full" : "smoke"}): no case fails, and every skipped case is a configuration or content Notion cannot honour (D294)`, RUN_TIMEOUT, () => tracked(report()));

  /** The report test's work: the whole run, then its checks (tracked as one, so `cleanup` waits for the last trash). */
  async function report(): Promise<void> {
    const current = await env();
    const requestsBefore = current.client.requests;
    let previous: VectorCase | undefined;
    /** The case objects the factory saw, by name: the kit reports outcomes by file and name, `env.skips` is keyed by object. */
    const cases = new Map<string, VectorCase[]>();
    const report = await runProviderConformance({
      ...(filter === undefined ? {} : { filter }),
      // D299: Notion assigns every Resource ID; the kit seeds without them and swaps.
      assignedIds: true,
      createProvider: async (config, testCase) => {
        if (testCase !== previous) await trashCasePages(current);
        if (TRACE && testCase !== previous) console.error(`[kit ${new Date().toISOString()}] ${current.client.requests} requests; ${testCase.op}: ${testCase.name}`);
        previous = testCase;
        const seen = cases.get(testCase.name) ?? [];
        if (!seen.includes(testCase)) cases.set(testCase.name, [...seen, testCase]);
        return notionProviderFor(config, testCase, current);
      },
    });
    await trashCasePages(current);
    const counts = new Map<string, number>();
    const unexplained: string[] = [];
    for (const outcome of report.outcomes.filter((o) => o.status === "skipped")) {
      const where = `${outcome.file} > ${outcome.name}`;
      // The harness checks live in a file of the kit's own (`checks`), absent from `vectorFiles`: a name with one case is enough.
      const named = cases.get(outcome.name) ?? [];
      const inFile = vectorFiles.find((f) => f.file === outcome.file)?.cases;
      const testCase = named.length === 1 ? named[0] : named.find((c) => inFile?.includes(c));
      const key = skipKey(outcome.reason ?? "", testCase, current);
      if (key === undefined || !Object.hasOwn(SKIP_REASONS, key)) {
        unexplained.push(`${where}: skipped for a reason SKIP_REASONS does not explain: ${outcome.reason}`);
        continue;
      }
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const failed: string[] = [];
    let unsupported = 0;
    for (const outcome of report.outcomes.filter((o) => o.status === "failed")) {
      const key = unsupportedKey(outcome.reason ?? "");
      if (key === undefined) {
        failed.push(`${outcome.file} > ${outcome.name}: ${outcome.reason}`);
        continue;
      }
      unsupported++;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.log(
      `notion kit (${FULL ? "full" : "smoke"}): ${report.passed} passed, ${report.failed - unsupported} failed, ${report.skipped + unsupported} skipped; ${current.client.requests - requestsBefore} requests, ${current.client.retries} retries`,
    );
    for (const [key, count] of [...counts].sort()) console.log(`  skipped ${count} (${key}): ${SKIP_REASONS[key]}`);
    assert.deepEqual(failed, []);
    assert.deepEqual(unexplained, []);
  }

  timedTest("notion kit: cleanup", CLEANUP_TIMEOUT, async () => {
    await Promise.allSettled([...inFlight]);
    await cleanup();
  });
}
