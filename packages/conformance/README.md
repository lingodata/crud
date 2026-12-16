# @crud-api/conformance

The conformance kit of the CRUD API reference implementation: the host value description language of the family's common vector format, the comparisons of actual outputs with what a vector case expects, and the runners of engine cases (`execute`) and sequences of engine steps (`sequence`, for asynchronous operations) against any provider with a testing harness. Provider packages use it to check themselves against the CRUD Base vectors and those of the extensions (Metadata, Relationships, Schema, Views, Async); the vectors of the Protocol adapters (`@crud-api/http`, `@crud-api/mcp`) reuse it to seed providers and compare results.

ESM only, requires Node 24 or later (also runs on Bun and Deno): the library uses only standard APIs, no `node:*` module and no file system access, so it runs under any test runner. Apache-2.0.

## Description language

```ts
import { fromDescription, hostEquals, matches, matchesJson, toDescription } from "@crud-api/conformance";

const value = fromDescription({ type: "object", value: { _id: "a", at: { type: "date", value: "2025-01-01T00:00:00.000Z" } } });
matches(value, { type: "object", value: { _id: { type: "match", kind: "any" }, at: { type: "date", value: "2025-01-01T00:00:00.000Z" } } }); // true
```

- `fromDescription(d, options?)` builds the host value a description names (common format, section 4); `toDescription(value, options?)` is its inverse, best effort for values outside the language (for failure messages).
- `hostEquals(a, b, options?)` is the structural equality of host values (NaN equals NaN, `-0` differs from `0`, objects by members in any order, arrays, sets and maps in order, Temporal by kind and text, unknown tags by tag and raw JSON).
- `matches(actual, d, options?)` compares a host value with a description in which matchers (`{ "type": "match", "kind": "uuidv7" | "uuid-base64url" | "crc32-base64url" | "string" | "any" }`, `MATCHER_KINDS`, `matchesKind`) may appear at any depth; `matchesJson(actual, expected)` does the same for plain JSON (meta members, error data).
- `options.codec`: the Server codec of a case (`options.server.codec`). An `unknown` description whose tag the codec knows builds the codec's host value (`$rel` with the default codec builds a `Rel`; with `typeSets: { references: false }` it stays an `UnknownTag`, D111), and host values of the codec's extension types are equal when the codec encodes them to the same typed value.

## Comparisons

`compareExpect`, `compareMeta` (a subset, except `warnings`: omitted means none), `compareError` (`code` and `rule`, `target` and a subset of `data` when listed) and `warningsMatch` (a multiset of `{ code, ...members }`, `message` never compared) throw a `ConformanceMismatch` when the actual output does not match; `compareMeta` and `compareError` also fail a reported Warning with a member whose name does not follow Base `WARN_MEMBER_NAMES`, listed or not, and `invalidWarningMembers(warnings)` lists such names (D114). Bugs of the case itself (an invalid option) are plain `Error`s.

## Engine cases

```ts
import { runEngineCase, providerConfigOf } from "@crud-api/conformance";

await runEngineCase(testCase, file, createMyProvider(providerConfigOf(testCase)));
```

- `runEngineCase(testCase, file, provider, { extensions? })` runs one `execute` case: it seeds `fixtures` through `provider.testing.seed` (with the Collection info of `options.provider.collections`: `key`, `atomic`, `idKinds`), builds the server from `options.server` (the codec by name: `"references"`), `options.clock`, `options.ids` and a deterministic random source, runs the request and compares `result`, `meta` and `state` (read through `provider.testing.snapshot`), or the expected `error`. It resolves when the case passes and throws a `ConformanceMismatch` otherwise.
- `prepareEngineCase(testCase, file, provider, { extensions? })` does the first half: it returns `{ server, provider, system?, runner, clock, setClock(instant), descriptionOptions, internalErrors, compareState(expectedState, ordered, where?) }` (`compareState` returns a Promise: await it), so a Protocol vector can drive the server through its adapter and compare the Collections afterwards. `runner` is the case's manual runner (`size`, `settle()`), which the `async` extension the kit builds uses (D176); `clock` is the clock the Server reads, `setClock` moves it (an ISO 8601 instant or epoch milliseconds).
- `executeRequest(prepared, input)` runs the request of an `execute` case or step on a prepared case, and `compareExecution(result, { expect, error }, prepared)` compares a result with it (it returns a Promise: await it, or a mismatch goes unnoticed): `result` for a synchronous result, `accepted` (`{ status, expiresAt?, id? }`) for an operation accepted to run asynchronously, whose Operation ID must be a UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID).
- `runSequenceCase(testCase, file, provider, { extensions?, system?, steps? })` runs one `sequence` case (D176): its steps in order on one prepared case, each compared as its op is, then `expect.state`. `ENGINE_STEPS` are `execute`, `lookup` (`{ id, meta? }` through `server.operations.get`, compared with `expect.state`: `status`, and `progress`, `expiresAt`, `createdAt`, `updatedAt`, `completedAt`, `result` when listed), `settle` (runs the manual runner) and `clock` (`input` an ISO instant). `steps` adds step runners (`(step, context) => Promise<void>`) by op, or replaces an engine one; `context` has the `testCase`, the `file`, the shared `prepared` case, the step `index` and `once(key, build)`, one value per case and key (the repository runner builds its HTTP handler and MCP layer with it). `sequenceSteps` reads the steps; `engineOnlySequence` tells whether every step is an engine step.
- `runInspectNativeCase(testCase, file, provider, { extensions? })` runs one native storage case (`inspectNative`, REPR_NATIVE_STORAGE): it prepares the case as an engine case, creates `input.resource` in `input.collection` through the server and asks `provider.testing.inspectNative(collection, id, input.path)` how the value is stored; `expect.ecsonTag` is the ECSON tag (`"$date"`) or `null` for the plain JSON form (REPR_DOWNGRADE), `expect.warnings` the Warnings of the create (omitted means none). It throws an `Error` when the harness has no `inspectNative`.
- The provider must be fresh for each case and honour `options.provider` (`ProviderConfig`, plain JSON); translating it is the provider's business. `keySpecOf` reads a `key` written as `"_id"` or a list of field path texts. `failWritesOf` turns the declarative `failWrites` (a list of `{ id, code, rule?, data?, on? }`) into the function form a provider option takes: a write of the Resource whose ID text is `id` (in a primitive of kind `on`, any when omitted) fails with `CrudError(code, { rule, data })`.

The vector format, the operations and their options are documented in `conformance/README.md` of the repository.

## Provider conformance

A provider package checks itself against the bundled CRUD Base vectors (`vectorFiles`) with a factory that builds a fresh provider for a case's `options.provider`:

```ts
import { test } from "node:test"; // or bun:test, or Deno.test
import { defineProviderConformance, runProviderConformance } from "@crud-api/conformance";

const createProvider = (config) => (canHonour(config) ? createMyProvider(config) : null);

// One test per case and per harness check, registered synchronously (call it at the top level of a test module).
defineProviderConformance({ createProvider }, test);

// Or a report: { passed, failed, skipped, outcomes: [{ file, name, rules, status, reason? }], skippedRules }.
const report = await runProviderConformance({ createProvider, extensions: [], filter: (testCase, file) => true });
```

For each engine case (`op: "execute"`), native storage case (`op: "inspectNative"`) and sequence case whose steps are all engine steps (`op: "sequence"` with `execute`, `lookup`, `settle` and `clock` steps, D176) kept by `filter`, in order:

1. Host capabilities: a case whose `requires` names a capability the host lacks (`temporal-native`, `float16array`, `buffer`; `hostCapabilities`, `missingHostCapabilities`) is skipped with `requires <names>`.
2. `createProvider(config, testCase)` is called with the case's `options.provider` (`{}` when omitted) and the case itself (D244; a factory that does not need it ignores it). Returning null skips the case with `provider cannot honour configuration`; throwing fails it.
3. Requirements (`requirementsOf(config, extensions)`, `unmetRequirements(requirements, provider.capabilities(), provider, role)`): the provider must have `testing.seed` and `testing.snapshot`, and every member of `options.provider` must match what the created provider declares:
   - `transactions`, `count`, `offset`, `cursor`, `clientIds`, `implicitCollections`, `systemCollections`, `projection`, `lateWarnings` (absent means false), `sortFields` (`sort.fields`) and `sortNullsLowest` (`sort.nullsLowest`): the same boolean;
   - `maxLimit`, `defaultLimit` (`pagination`) and `generator` (`ids.generator`): equal;
   - `idKinds` (`ids.kinds`), `operators` and `nativeTypes`: the same set (`"all"` only equals `"all"`); `queryFormats`: the same list, in order;
   - `nativeTypesIncluding`: at least the listed ECSON tags among `nativeTypes` (`"all"` meets any list); the Metadata cases require `["$date", "$rel"]` (D124), the Relationships cases `["$rel"]` (D133);
   - `collections`: seeded through `testing.seed` with their Collection info;
   - `schema`: the provider has Data source schema hooks (`provider.schema`, D149); the factory returns null when it cannot build the Data source the member describes (Collections with their own schema, `ownSchema`);
   - `pipeline`: `true` or `{ "filter"?, "sort"? }` (each flag defaults true), the native `pipeline` format of `@crud-api/memory` that the Views vectors use to stand in for a Data source's native query language (D162, D165). The provider must declare `application/vnd.crud-api.memory-pipeline+json` among its `queryFormats` and its `nativeCombination` must equal `{ filter, sort }`; a provider that does not run the format skips the case (`pipeline: requested the format ..., the provider declares ...`). `false` is a bug of the case: a case that needs no pipeline leaves the member out;
   - `failWrites`, `nativeQuery`, `integers` (`"int64"`: the Data source holds integers within int64 only, so a `bigint` outside it fails with `UNSUPPORTED`, D218) and `ownSchema` (only `false`: no Collection of the case has a schema of its own, S112): only the factory can honour them, so returning a provider for such a config is the promise that it does; `collections.<slug>.atomic: false` (S112) is the same promise, that writes on several Resources of that Collection are not atomic;
   - any other member is unmet (`unknown option <name>`), never ignored.

   The extensions the case's server enables (the kit's `extensions` and the case's `options.server.extensions`) add their own requirements (D153 amended): `schema` needs the system storage to declare `systemCollections` (`extensions.schema: the system storage does not declare systemCollections`) and the data provider to have `listCollections` (`extensions.schema: the provider has no listCollections`); `views` (D165) needs the system storage to declare `systemCollections` (`extensions.views: ...`), since it keeps the Views in `<slug>/@views`; `async` (D176) needs it too (`extensions.async: ...`), since it keeps the operation states in `@operations`.

   Any unmet requirement skips the case with `unmet requirements: <option>: requested ..., the provider declares ...; ...`. A provider whose capabilities contradict the configuration is therefore skipped, not run.

   A case with `options.server.system: "separate"` (D140) runs with a system storage other than the provider under test: the kit calls `createProvider(config, testCase)` a second time with the same config and case and checks the second provider too (`unmet requirements of the system storage: ...`). The second call must return storage independent from the first one (another store, not a view of the same data), otherwise the system Collections (`@schema`, `<slug>/@views`, `@operations`) land among the data Collections. The members of `options.provider` apply to both providers; `systemCollections` of an extension only to the system storage, `listCollections` only to the data provider.
4. A native storage case needs `testing.inspectNative`: without it the case is skipped with `testing.inspectNative missing`.
5. The case runs (`runEngineCase`, `runInspectNativeCase` or `runSequenceCase`, with `extensions`, plus the extensions the case enables in `options.server.extensions`: `"metadata"` is `metadata()` of `@crud-api/metadata`, `"relationships"` is `relationships()` of `@crud-api/relationships` `"schema"` is `schema()` of `@crud-api/schema` `"views"` is `views()` of `@crud-api/views` (D165; it needs `"schema"` and `"metadata"` enabled too, as the Server checks) and `"async"` is `asyncOperations()` of `@crud-api/async` with the case's manual runner (D176; `{ "extension": "async", "options": { "operations", "only", "retention", "pollInterval", "operationIds", "owner", "maxRunning", "maxRunningPerOwner" } }`, where `operationIds` lists the Operation IDs handed out in order and `owner: true` makes a string `meta.principal` the owner of a state; a case that names `async` always gets the kit's own, even when `extensions` has an instance), or built with the case's options from `{ "extension", "options" }` (`{ "extension": "views", "options": { "views": { "orders": [ ... ] } } }` gives configuration Views), in the case's order, so the Metadata, Relationships, Schema and Views vectors run against any provider that meets their requirements, D124, D133, D137, D153, D165). The kit builds a fresh instance per case; do not pass a `schema()`, `views()` or `asyncOperations()` instance in `extensions`, since one instance serves one Server (D139) and the second case would fail when it attaches: passed, or failed with the mismatch message. A broken case (an invalid option) also fails: nothing is reported as passed unless it ran and matched.

Then the harness checks run, once each, with a fresh provider for their configuration (the same steps 2 and 3, except that a provider without `testing.seed` and `testing.snapshot` fails the check instead of being skipped). They are reported, and registered as tests, as `check: <name>`, in the file `checks` with op `check` (so `filter` can keep or drop them):

- `check: prepare purity` (rules WRITE_ATOMIC_STRICT, META_WARN_PREFERENCE): a find, findByIds, insert, replace and remove request on a seeded scratch Collection, each prepared twice, must give equal results (functions compared as a marker) or the same error, the same Warnings, never a Promise, and no change seen through `testing.snapshot`.
- `check: insert order` (rule RES_DETERMINISTIC_WRITES; configuration `{ generator: "provider" }`): one `insert` of three Resources without IDs must return them in request order, each with a distinct generated ID.

`checkPreparePurity(provider)`, `checkInsertOrder(provider)` and `harnessChecks` are exported for a provider's own tests. A check's case has as input the Resources the check seeds or writes, `{ collection: "scratch", resources: [<description>, ...] }` (D244).

### Typed Data sources: `caseResources`

A Data source whose Collections need a shape before data arrives (a table with one typed column per Field) provisions it in the factory from the case (D244): `caseResources(testCase)` returns a `ReadonlyMap<string, readonly Resource[]>`, per Collection, the best-effort union of every Resource the case seeds (`fixtures`; a Collection of `options.provider.collections` appears, possibly empty), writes (`create` and `replace` bodies; Merge Patch and JSON Patch documents applied to their target Resource, `add`, `replace`, `copy` and `move` values placed at their paths; the copy of `clone`; the `inspectNative` Resource; a harness check's input) or expects (`expect.state`, `error.state`; a matcher becomes `undefined` for `any`, `""` for the string kinds), the steps of a sequence in order, decoded with the case's Server codec. It favours completeness over precision: it never throws, may list Resources that never exist (a `patchByQuery` patch applied to every Resource of the Collection), and does not say whether a Collection exists before the case (`fixtures` and `options.provider.collections` do). Values only an extension, the core or the provider write (`_meta`, generated Resource IDs, `@operations` documents) appear only when a state lists them.

A Data source that reads every column of a table, a missing value as `null` (`@crud-api/postgres`, D231), passes `absentReadsAsNull: true` to `runProviderConformance` or `defineProviderConformance` (D248): a top-level member that is `null` in an actual Resource of `expect.result`, `expect.state` or `error.state` and absent from the described one counts as absent. It is test tooling, not a capability: members below the top level, a `null` the case lists, and every other comparison are unchanged, and a case whose operation itself depends on the Field being absent (a JSON Patch `remove` of it) still fails, for the factory to skip with its own reason.

A Data source that assigns every Resource ID itself and refuses the Client's (`clientIds: false` with the generator `"provider"`, as `@crud-api/notion`, D284) passes `assignedIds: true` (D299). The kit seeds each fixture of a Data Collection without its `_id`, one at a time in the order of the vectors' IDs, learns the ID the provider assigned from `testing.snapshot`, and lets it stand for the vector's: swapped into the request, and back in the result, the state, the Warnings and the error data before they are compared; `failWrites` entries follow the assigned IDs too. A case that cannot run that way is skipped with a reason starting `assignedIds: `: it writes an ID of its own (a create carrying `_id`, a clone given the copy's ID, an upsert), names a View like a fixture, holds `$rel` or a composite key in its fixtures, fixes the core's IDs (`options.ids`) or expects a generated ID by format, or compares `_id` by order or pattern. It is test tooling, not a capability: nothing passes without running.

Members absent from `options.provider` are not required: the provider runs the case with its own defaults. The vectors are written against the defaults of `@crud-api/memory` (the reference configuration), so a provider whose defaults differ (no transactions, no Matched Count, ...) may fail a case that relies on a default without stating it; such a failure is reported, never hidden.

`skippedRules` lists the rules (`rule` and `error.rule`) cited only by skipped or failed cases: the optional rules the provider does not cover. With `defineProviderConformance` a failure rejects the case's test with the `ConformanceMismatch`; a skipped case's test passes after logging `skipped: <reason>`, since test runners share no skip API (use `runProviderConformance` for the count of skipped cases).

## Conformance

`conformance` declares the kit: the CRUD Base specification `0.4.0` and the vector file format `1` (the family's common format with the CRUD additions).

```ts
import { conformance } from "@crud-api/conformance";
```

## HTTP notebooks (any running Server)

The package also ships the HTTP conformance notebooks (`http/*.http`, [httpyac](https://httpyac.github.io)), generated from the HTTP vectors: a black-box suite that tests any running CRUD API Server over the network, and documents each endpoint and scenario with the rules it checks (D188). httpyac is an optional peer dependency: the kit above never needs it.

**The suite creates, changes and deletes data. Run it only against a test Server.**

```sh
npm install -D @crud-api/conformance httpyac
npx crud-api-conformance http://localhost:3000 --confirm-writes                  # every notebook
npx crud-api-conformance http://localhost:3000 --confirm-writes views async --junit > report.xml
```

Options: `--collection <slug>` (one existing Collection, for Servers that do not create Collections implicitly), `--clock` (also the cases that wait for the Server's clock), `--junit`, `--var name=value` (`prefix`, `settleTimeout`, `maxClockWait`, `absentReadsAsNull`, `assignedIds`). `assignedIds=true` is the notebooks' counterpart of the kit option above (D300): fixtures are created without their `_id`, the IDs the Server assigns replace the vectors' in each request and are put back in each response, and a case that depends on an ID's value skips with the reason. `absentReadsAsNull=true` is the notebooks' counterpart of the kit option above (D249), for a Server whose Data source reads a missing value as `null`: a top-level member that is `null` in an actual Resource (a body, an element of a list body, a state list) and absent from the expected one counts as absent; members inside a Field, Problem Details members and a `null` the case expects compare as always. The exit code is httpyac's: 0 when every request passed or was skipped. Without the bin, run httpyac in the notebooks' directory:

```sh
cd node_modules/@crud-api/conformance/http
npx httpyac@6 send "*.http" --all --var baseUrl=http://localhost:3000 --var confirmWrites=true
```

Each run uses Collections of its own, named `crud-conformance-test-<UTC date and time>-<random>-<case>-<name>` (such as `crud-conformance-test-20261207t213045-k3f9-12-orders`), seeds them through the API and empties them at the end. Base cannot delete a Collection, so empty Collections remain: on a test Server used often, give a fixed Collection with `collection=<slug>` (`--collection`): the suite empties and reuses it, so runs leave nothing behind (the cases that need two or more Collections are then skipped). Capabilities come from the Server's responses (`CRUD-Specs`, `UNSUPPORTED`, `NEGOTIATION`), and a case the Server cannot run is skipped, not failed. `http/REPORT.md` lists the vector cases left out (those only an in-process runner can reproduce) with their reason; the repository's `conformance/README.md` section 10 describes the rules.

## Limits

- The kit runs engine cases, native storage cases, sequences of engine steps and the harness checks only. Protocol cases (`http`, `mcp`), and sequences with an `http` or `mcp` step, run in the repository runner against `@crud-api/memory` and are never offered to `filter`, because they need the adapters (D100, D106, D176).
- `check: prepare purity` watches only its scratch Collection and only synchronously: a `prepare` that changes something else is not seen, and a `prepare` that always throws the same error passes the equality part (D91).
- `vectorFiles` is generated (`bun run vectors`, checked by `bun run vectors:check`) and written as JSON, so `-0` becomes `0` in it (D89).
- The vectors are written against the defaults of `@crud-api/memory`; a provider with other defaults may fail a case that relies on one without stating it (D90).
