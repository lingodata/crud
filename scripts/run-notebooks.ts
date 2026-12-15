// Runs the HTTP conformance notebooks (conformance/http/*.http) with httpyac against the reference Server
// (scripts/notebooks-server.ts) on a free port, and fails unless every request passes or is skipped (D188). Node only:
// httpyac is a Node program.
//
//   node --conditions=@crud-api/source scripts/run-notebooks.ts [--clock] [--provider memory|mongodb|postgres] [--junit <file>] [notebook.http ...]
//
// --clock also runs the cases that wait for the Server's clock (clockTests=true; the reference Server keeps
// operation states RETENTION_MS). --provider mongodb runs the reference Server on a fresh database of the MongoDB
// server at CRUD_MONGODB_URL, dropped at the end (default: memory); --provider postgres on a fresh schema of the
// PostgreSQL server at CRUD_POSTGRES_URL holding the tables of packages/postgres/test/notebooks.sql (D245), dropped at
// the end. Without notebook names, every notebook runs.
import { spawn } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../conformance/runner/vectors.ts";
import {
  REFERENCE_PROVIDERS,
  startReferenceServer,
  type ReferenceProvider,
} from "./notebooks-server.ts";

export interface NotebookRun {
  readonly exitCode: number;
  readonly junit: string;
  readonly summary: {
    readonly tests: number;
    readonly failures: number;
    readonly errors: number;
    readonly skipped: number;
  };
}

/** The httpyac CLI of the repository's devDependencies. */
function httpyacBin(): string {
  const require = createRequire(import.meta.url);
  return join(
    dirname(require.resolve("httpyac/package.json")),
    "bin",
    "httpyac.js",
  );
}

const count = (junit: string, attribute: string): number =>
  Number(
    new RegExp(`<testsuites[^>]* ${attribute}="(\\d+)"`).exec(junit)?.[1] ??
      NaN,
  );

/** Runs httpyac on `notebooks` (file names under conformance/http/) with `vars`; its exit code and JUnit report. */
async function httpyac(
  notebooks: readonly string[],
  vars: readonly string[],
): Promise<{ exitCode: number; junit: string }> {
  const args = [
    httpyacBin(),
    "send",
    ...notebooks,
    "--all",
    "--junit",
    ...vars.flatMap((v) => ["--var", v]),
  ];
  const out = mkdtempSync(join(tmpdir(), "crud-notebooks-"));
  try {
    const fd = openSync(join(out, "junit.xml"), "w");
    const child = spawn(process.execPath, args, {
      cwd: join(repoRoot, "conformance", "http"),
      stdio: ["ignore", fd, "inherit"],
    });
    const stop = (): void => void child.kill("SIGTERM");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const exitCode = await new Promise<number>((resolve) =>
      child.on("close", (code) => resolve(code ?? 1)),
    ).finally(() => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
    closeSync(fd);
    return { exitCode, junit: readFileSync(join(out, "junit.xml"), "utf8") };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** The summary of a JUnit report, from its `<testsuites>` attributes. */
const summaryOf = (junit: string): NotebookRun["summary"] => ({
  tests: count(junit, "tests"),
  failures: count(junit, "failures"),
  errors: count(junit, "errors"),
  skipped: count(junit, "disabled"),
});

/** One JUnit report holding the suites of `reports` (one httpyac run each), with the summed counts. */
export function mergeJunit(reports: readonly string[]): string {
  const sums = reports
    .map(summaryOf)
    .reduce((a, b) => ({
      tests: a.tests + b.tests,
      failures: a.failures + b.failures,
      errors: a.errors + b.errors,
      skipped: a.skipped + b.skipped,
    }));
  const suites = reports
    .map(
      (junit) =>
        /<testsuites[^>]*>([\s\S]*)<\/testsuites>/
          .exec(junit)?.[1]
          ?.replace(/^\n|\n$/g, "") ?? "",
    )
    .filter((body) => body.trim() !== "");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="httpyac" tests="${sums.tests}" errors="${sums.errors}" disabled="${sums.skipped}" failures="${sums.failures}">\n${suites.join("\n")}\n</testsuites>\n`;
}

/**
 * Runs `notebooks` (file names under conformance/http/) against a fresh reference Server. When the Server fixes the
 * Collection prefix of each notebook (`prefixOf`: tables made in advance, D245), each notebook runs in its own httpyac
 * process with that prefix, so the runtime's case numbers, and with them the Collection names, restart at 1 per
 * notebook; the reports are merged into one.
 */
export async function runNotebooks(
  notebooks: readonly string[],
  options: { clock?: boolean; provider?: ReferenceProvider; assignedIds?: boolean } = {},
): Promise<NotebookRun> {
  const server = await startReferenceServer(0, {
    provider: options.provider ?? "memory",
  });
  try {
    const vars = [
      `baseUrl=${server.url}`,
      "confirmWrites=true",
      ...(options.clock === true ? ["clockTests=true"] : []),
      ...(options.assignedIds === true ? ["assignedIds=true"] : []),
      ...(server.variables ?? []).filter((v) => !(options.assignedIds === true && v === "assignedIds=true")),
    ];
    const { prefixOf } = server;
    const runs = prefixOf === undefined ? [await httpyac(notebooks, vars)] : [];
    if (prefixOf !== undefined)
      for (const notebook of notebooks)
        runs.push(
          await httpyac([notebook], [...vars, `prefix=${prefixOf(notebook)}`]),
        );
    const junit =
      runs.length === 1
        ? (runs[0]?.junit ?? "")
        : mergeJunit(runs.map((r) => r.junit));
    return {
      exitCode: runs.find((r) => r.exitCode !== 0)?.exitCode ?? 0,
      junit,
      summary: summaryOf(junit),
    };
  } finally {
    await server.close();
  }
}

/** The test cases of a JUnit report whose body holds `<tag`, as `suite: test name` lines. */
function casesWith(junit: string, tag: string): string[] {
  const out: string[] = [];
  for (const suite of junit.split("<testsuite ").slice(1)) {
    const name = /^name="([^"]*)"/.exec(suite)?.[1] ?? "?";
    // A test case may hold <properties> before its <failure> or <error> (httpyac does for script errors).
    for (const m of suite.matchAll(
      /<testcase name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g,
    ))
      if ((m[2] ?? "").includes(`<${tag}`)) out.push(`${name}: ${m[1]}`);
  }
  return out;
}

/** The failed and errored test cases of a JUnit report, as `suite: message` lines. */
export const failuresOf = (junit: string): string[] => [
  ...casesWith(junit, "failure"),
  ...casesWith(junit, "error"),
];

/**
 * The reasons a correct reference Server may give for a skip (D188): it has every extension, so the cases that check
 * a Server without one are skipped, and so are the clock cases without --clock. `request is skipped` is httpyac's own
 * result for a request the runtime cancelled, which always comes with one of these. Any other reason (fixtures that
 * cannot be created, UNSUPPORTED, a missing extension) means the reference Server or the notebooks regressed.
 */
const EXPECTED_SKIPS = [
  /^skipped: the case checks a Server without [a-z, ]+, and this Server announces it$/,
  /^skipped: the case moves the clock: set clockTests=true to run it$/,
  // assignedIds (a Server that assigns every ID): a case whose outcome depends on an ID's value, with the reason.
  /^skipped: assignedIds: /,
  /^request is skipped$/,
];

/** The skipped test cases of a JUnit report whose reason is not one EXPECTED_SKIPS allows. */
export function unexpectedSkipsOf(junit: string): string[] {
  const unescape = (t: string): string =>
    t
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  return casesWith(junit, "skipped").filter((line) => {
    const reason = unescape(line.slice(line.indexOf(": ") + 2));
    return !EXPECTED_SKIPS.some((re) => re.test(reason));
  });
}

/** What a correct reference Server gives for a case on one provider: a failure or a skip, and why. */
export interface ExpectedOutcome {
  readonly outcome: "failed" | "skipped";
  readonly reason: string;
}

const REGEXP_FIXTURE =
  "the fixture's pattern is a $regexp, which no PostgreSQL column type stores (D230): jsonb holds its plain JSON form, downgraded (D233), so the Resource never reads back with the vector's regular expression";

/**
 * D245: the cases a correct reference Server fails or skips on one provider only, because the provider cannot store
 * what the vector, written against memory, expects. A closed list per provider, by case ID, each with its reason; a
 * failure or skip of any other case fails the run, and so does a listed case that no longer fails or skips (the list
 * never outlives its reason). Not listed, because the runtime compares them as absent (absentReadsAsNull): the `null`
 * of a column a Resource does not set (D231, S105).
 */
/**
 * The notebook cases whose fixtures cannot be created on Notion (measured on 2026-12-15, with assigned IDs, D300): each
 * POSTs its fixtures into a Collection the Server creates implicitly, a database with no Field property (D281, D282).
 */
const NOTION_UNTYPED_FIXTURE_CASES: readonly string[] = [
  "async_001",
  "async_002",
  "async_003",
  "async_004",
  "async_005",
  "async_006",
  "async_007",
  "async_009",
  "async_010",
  "async_011",
  "async_012",
  "async_014",
  "async_015",
  "async_016",
  "async_017",
  "base_001",
  "base_002",
  "base_003",
  "base_004",
  "base_005",
  "base_006",
  "base_007",
  "base_008",
  "base_009",
  "base_010",
  "base_011",
  "base_012",
  "base_013",
  "base_014",
  "base_015",
  "base_016",
  "base_017",
  "base_018",
  "base_019",
  "base_022",
  "base_023",
  "base_024",
  "base_025",
  "base_026",
  "base_027",
  "base_028",
  "base_029",
  "base_030",
  "base_031",
  "base_032",
  "base_033",
  "base_034",
  "base_035",
  "base_036",
  "base_037",
  "base_039",
  "base_040",
  "base_041",
  "base_042",
  "base_043",
  "base_044",
  "base_045",
  "base_046",
  "base_047",
  "base_048",
  "base_049",
  "base_050",
  "base_051",
  "base_052",
  "base_053",
  "base_054",
  "base_055",
  "base_056",
  "base_057",
  "base_058",
  "base_059",
  "base_060",
  "base_061",
  "base_062",
  "base_063",
  "base_064",
  "base_065",
  "base_066",
  "base_067",
  "base_068",
  "base_069",
  "base_070",
  "base_071",
  "base_072",
  "base_073",
  "base_074",
  "base_075",
  "base_083",
  "base_084",
  "base_085",
  "base_086",
  "base_087",
  "base_088",
  "base_089",
  "base_090",
  "base_091",
  "base_092",
  "base_093",
  "base_094",
  "base_095",
  "base_096",
  "base_097",
  "base_098",
  "base_099",
  "base_100",
  "base_101",
  "base_102",
  "base_103",
  "base_104",
  "base_105",
  "base_106",
  "base_107",
  "base_108",
  "base_109",
  "base_110",
  "base_111",
  "base_112",
  "base_113",
  "base_114",
  "base_115",
  "base_116",
  "base_117",
  "base_118",
  "base_119",
  "base_120",
  "base_121",
  "base_122",
  "base_123",
  "base_125",
  "base_126",
  "base_127",
  "base_128",
  "base_129",
  "base_130",
  "base_131",
  "base_132",
  "base_133",
  "base_134",
  "base_135",
  "base_136",
  "base_137",
  "base_138",
  "base_139",
  "base_140",
  "base_141",
  "base_142",
  "base_143",
  "base_144",
  "base_145",
  "base_146",
  "base_147",
  "base_148",
  "base_149",
  "base_150",
  "base_151",
  "base_152",
  "base_153",
  "base_154",
  "base_155",
  "base_156",
  "base_157",
  "base_158",
  "base_159",
  "base_160",
  "base_161",
  "base_162",
  "base_163",
  "base_164",
  "base_165",
  "base_167",
  "base_168",
  "base_169",
  "base_170",
  "base_171",
  "base_172",
  "base_173",
  "base_174",
  "base_175",
  "base_176",
  "base_177",
  "base_178",
  "base_183",
  "base_184",
  "base_185",
  "base_186",
  "base_187",
  "base_188",
  "base_189",
  "base_190",
  "base_191",
  "base_192",
  "base_193",
  "base_194",
  "base_195",
  "base_196",
  "base_197",
  "base_198",
  "base_199",
  "base_200",
  "base_201",
  "base_202",
  "base_203",
  "base_204",
  "base_205",
  "base_206",
  "base_207",
  "base_208",
  "base_209",
  "base_210",
  "base_211",
  "base_212",
  "base_213",
  "base_214",
  "base_215",
  "base_216",
  "base_217",
  "base_218",
  "base_219",
  "base_220",
  "base_221",
  "base_222",
  "base_223",
  "base_224",
  "base_225",
  "base_226",
  "base_227",
  "base_228",
  "base_229",
  "base_230",
  "base_231",
  "base_232",
  "base_233",
  "base_234",
  "base_235",
  "base_236",
  "base_237",
  "base_238",
  "base_239",
  "base_240",
  "base_241",
  "base_242",
  "base_243",
  "base_244",
  "base_245",
  "base_246",
  "base_247",
  "base_248",
  "base_249",
  "base_250",
  "base_251",
  "base_252",
  "base_253",
  "base_254",
  "base_255",
  "base_256",
  "base_257",
  "base_258",
  "base_259",
  "base_260",
  "base_261",
  "base_262",
  "base_263",
  "base_264",
  "base_267",
  "base_268",
  "base_269",
  "base_270",
  "base_271",
  "base_272",
  "base_273",
  "base_274",
  "base_275",
  "base_276",
  "base_277",
  "base_278",
  "base_279",
  "base_280",
  "base_281",
  "base_282",
  "base_283",
  "base_284",
  "base_285",
  "base_286",
  "base_287",
  "base_288",
  "base_289",
  "base_290",
  "base_292",
  "base_293",
  "metadata_001",
  "metadata_002",
  "metadata_003",
  "metadata_004",
  "metadata_005",
  "metadata_006",
  "metadata_007",
  "metadata_008",
  "metadata_009",
  "metadata_010",
  "metadata_011",
  "metadata_012",
  "metadata_013",
  "metadata_014",
  "metadata_015",
  "metadata_016",
  "metadata_017",
  "metadata_018",
  "metadata_019",
  "metadata_020",
  "metadata_021",
  "metadata_022",
  "metadata_023",
  "metadata_024",
  "metadata_025",
  "metadata_026",
  "metadata_027",
  "metadata_028",
  "metadata_029",
  "metadata_030",
  "metadata_031",
  "metadata_032",
  "metadata_033",
  "metadata_034",
  "relationships_001",
  "relationships_002",
  "relationships_003",
  "relationships_004",
  "relationships_005",
  "relationships_006",
  "relationships_007",
  "relationships_008",
  "relationships_009",
  "relationships_010",
  "relationships_011",
  "relationships_012",
  "relationships_013",
  "relationships_014",
  "relationships_015",
  "relationships_016",
  "relationships_017",
  "relationships_018",
  "relationships_019",
  "relationships_020",
  "relationships_021",
  "relationships_022",
  "schema_002",
  "schema_003",
  "schema_004",
  "schema_005",
  "schema_006",
  "schema_007",
  "views_001",
  "views_002",
  "views_003",
  "views_004",
  "views_005",
  "views_006",
  "views_007",
  "views_008",
  "views_009",
  "views_010",
  "views_011",
  "views_012",
  "views_013",
  "views_014",
  "views_015",
  "views_016",
  "views_017",
  "views_018",
  "views_019",
  "views_020",
  "views_021",
  "views_022",
  "views_023",
  "views_024",
  "views_025",
  "views_026",
  "views_027",
  "views_028",
  "views_029",
  "views_030",
  "views_031",
  "views_032",
  "views_033",
  "views_034",
  "views_035",
  "views_036",
  "views_037",
  "views_038",
  "views_039",
  "views_040",
  "views_041",
  "views_042",
  "views_043",
  "views_044",
  "views_045",
  "views_046",
];

export const EXPECTED_OUTCOMES: Readonly<
  Record<ReferenceProvider, Readonly<Record<string, ExpectedOutcome>>>
> = {
  memory: {},
  mongodb: {},
  postgres: {
    base_269: {
      outcome: "skipped",
      reason:
        "the JSON5 patch writes the number 13 into big, an int8 column (its fixture value is a $bigint): a typed column never receives a value of another model type (D230, S107), so the patch is UNSUPPORTED",
    },
    base_272: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_279: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_284: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_285: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_286: {
      outcome: "failed",
      reason: `${REGEXP_FIXTURE}; the patch's test of /pattern against the regular expression fails (INVALID_PATCH)`,
    },
    base_287: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_288: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_289: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_290: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_292: { outcome: "failed", reason: REGEXP_FIXTURE },
    base_293: { outcome: "failed", reason: REGEXP_FIXTURE },
    ...Object.fromEntries(
      ["schema_002", "schema_003"].map((id) => [
        id,
        {
          outcome: "failed",
          reason:
            "a PostgreSQL table enforces its own schema (D242): the stored schema carries each column's dbType (SCHEMA_DB_TYPE_INFER), so the raw schema read back is not the one written",
        } satisfies ExpectedOutcome,
      ]),
    ),
  },
  notion: {
    // Measured on 2026-12-15 against Notion with assigned IDs (D300): 419 cases, 397 skipped here, 22 skipped as EXPECTED_SKIPS allows, 0 failed.
    ...Object.fromEntries(
      NOTION_UNTYPED_FIXTURE_CASES.map((id) => [
        id,
        {
          outcome: "skipped",
          reason:
            "the case POSTs its fixtures into a Collection the Server creates implicitly, a Notion database with the ID and Metadata columns and no Field property, and a write naming a Field the database has no property for is UNSUPPORTED (D281, D282): the runtime skips the case when its fixtures cannot be created",
        } satisfies ExpectedOutcome,
      ]),
    ),
  },
};

/** The case ID of a `suite: test` line of a JUnit report (`base_007_put_...: body` is `base_007`). */
const caseIdOf = (line: string): string =>
  /^[a-z]+_\d+/.exec(line)?.[0] ?? line;

/**
 * The failures and unexpected skips of a run, less the cases `expected` lists with that outcome; and the listed cases
 * of the notebooks that ran that neither failed nor skipped as listed.
 */
export function checkOutcomes(
  junit: string,
  expected: Readonly<Record<string, ExpectedOutcome>>,
  notebooks: readonly string[],
): {
  failed: string[];
  unexpectedSkips: string[];
  expected: string[];
  unmet: string[];
} {
  const failedAll = failuresOf(junit);
  const skippedAll = unexpectedSkipsOf(junit);
  const listed = (line: string, outcome: ExpectedOutcome["outcome"]): boolean =>
    expected[caseIdOf(line)]?.outcome === outcome;
  const ran = new Set(notebooks.map((n) => n.replace(/\.http$/, "")));
  const seen = new Set(
    [
      ...failedAll.filter((l) => listed(l, "failed")),
      ...skippedAll.filter((l) => listed(l, "skipped")),
    ].map(caseIdOf),
  );
  return {
    failed: failedAll.filter((l) => !listed(l, "failed")),
    unexpectedSkips: skippedAll.filter((l) => !listed(l, "skipped")),
    expected: [...seen].sort(),
    unmet: Object.keys(expected).filter(
      (id) => ran.has(id.slice(0, id.lastIndexOf("_"))) && !seen.has(id),
    ),
  };
}

export interface RunOptions {
  readonly clock: boolean;
  /** `--assigned-ids`: seed the fixtures without their IDs and swap the ones the Server assigns (as for Notion, D284). */
  readonly assignedIds: boolean;
  readonly provider: ReferenceProvider;
  readonly junitFile: string | undefined;
  /** The notebooks named on the command line (none: every notebook). */
  readonly notebooks: readonly string[];
}

/** The options of a command line (`argv` without the program); fails on a `--provider` it does not know. */
export function parseArgs(argv: readonly string[]): RunOptions {
  const valueOf = (flag: string): { at: number; value: string | undefined } => {
    const at = argv.indexOf(flag);
    return { at, value: at >= 0 ? argv[at + 1] : undefined };
  };
  const junit = valueOf("--junit");
  const provider = valueOf("--provider");
  if (
    provider.at >= 0 &&
    !REFERENCE_PROVIDERS.includes(provider.value as ReferenceProvider)
  )
    throw new Error(
      `run-notebooks: --provider takes ${REFERENCE_PROVIDERS.slice(0, -1).join(", ")} or ${REFERENCE_PROVIDERS.at(-1)}, not ${provider.value ?? "nothing"}`,
    );
  const values = new Set(
    [junit.at, provider.at].filter((at) => at >= 0).map((at) => at + 1),
  );
  return {
    clock: argv.includes("--clock"),
    assignedIds: argv.includes("--assigned-ids"),
    provider: (provider.value as ReferenceProvider | undefined) ?? "memory",
    junitFile: junit.value,
    notebooks: argv.filter((a, i) => a.endsWith(".http") && !values.has(i)),
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  const { clock, assignedIds, provider, junitFile, notebooks: named } = parseArgs(argv);
  const notebooks =
    named.length > 0
      ? named
      : readdirSync(join(repoRoot, "conformance", "http"))
          .filter((f) => f.endsWith(".http"))
          .sort();
  const run = await runNotebooks(notebooks, { clock, provider, assignedIds });
  if (junitFile !== undefined) writeFileSync(junitFile, run.junit);
  const { tests, failures, errors, skipped } = run.summary;
  const outcomes = checkOutcomes(
    run.junit,
    EXPECTED_OUTCOMES[provider],
    notebooks,
  );
  for (const line of outcomes.failed) console.error(`FAILED ${line}`);
  for (const line of outcomes.unexpectedSkips)
    console.error(`UNEXPECTED SKIP ${line}`);
  for (const id of outcomes.unmet)
    console.error(
      `EXPECTED ${EXPECTED_OUTCOMES[provider][id]?.outcome.toUpperCase()} BUT DID NOT ${id}: ${EXPECTED_OUTCOMES[provider][id]?.reason}`,
    );
  const listed =
    outcomes.expected.length > 0
      ? `, ${outcomes.expected.length} cases failed or skipped as EXPECTED_OUTCOMES lists for ${provider}`
      : "";
  console.log(
    `httpyac (${provider}): ${notebooks.join(", ")}: ${tests} tests, ${failures} failures, ${errors} errors, ${skipped} skipped, ${outcomes.unexpectedSkips.length} unexpected skips${listed} (exit ${run.exitCode}).`,
  );
  // httpyac exits non-zero on any failed test, the listed ones too: then only the lists decide.
  const clean =
    outcomes.failed.length === 0 &&
    outcomes.unexpectedSkips.length === 0 &&
    outcomes.unmet.length === 0 &&
    Number.isFinite(tests);
  return clean && (run.exitCode === 0 || outcomes.expected.length > 0) ? 0 : 1;
}

const isEntry =
  import.meta.main ??
  (process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href);
if (isEntry) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    // A missing CRUD_MONGODB_URL or an unknown --provider: the message says what to do, a stack trace would bury it.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
