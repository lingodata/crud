// The PostgreSQL provider: the provider contract of @crud-api/core over the tables of one PostgreSQL schema, one typed
// column per Field (D229). Each primitive follows the semantics of `@crud-api/memory` (its `executeOn`), with keys as
// D236 says and values as D230 says (`values.ts`). `prepare` translates without I/O, on the catalog snapshot the
// preceding `collection()` loaded; `execute` runs in one transaction with the provider's session settings, takes the
// table lock first and checks that the table did not change since (D229).

import {
  canonicalId,
  CrudError,
  idOf,
  setKey,
  type CollectionInfo,
  type Ctx,
  type ExecCtx,
  type Prepared,
  type PrepareCtx,
  type PrimitiveRequest,
  type PrimitiveResult,
  type Provider,
  type ProviderCapabilities,
  type RenderedQuery,
  type Resource,
  type ResourceId,
  type Warning,
} from "@crud-api/core";
import { createCodec, type Codec } from "@ecson/core";
import type { ClientBase, Pool } from "pg";
import { implicitCatalog, lockAndCheck, readFormOf, type Catalog } from "./catalog.ts";
import { collectionOf, createCollection, dropEmptyCollection, listCollections, type CollectionsDeps } from "./collections.ts";
import { notFound, transactionError } from "./errors.ts";
import { emptyFindResult, executeFind, executeFindByIds, findByIdsStatement, prepareFind, readsSeveralTimes, selectedColumns, type FindPlan } from "./find.ts";
import { assertKey, keyCondition, lookup } from "./keys.ts";
import { capabilitiesOf, resolveOptions, type PostgresProviderOptions, type WriteRequest } from "./options.ts";
import { inTransaction, Params, qualified, run, type Access, type Scope, type Statement } from "./sql.ts";
import { inspectMeta } from "./meta.ts";
import { setupCommand, setupPostgresCollections } from "./setup.ts";
import { checkTableName } from "./names.ts";
import { acceptsCollation } from "./collation.ts";
import { executeSchemaPlan, planSchema, schemaHooks, type SchemaPlan } from "./schema.ts";
import { createSystemTable, isSystemTable, systemCatalog, systemInfo, tableExists } from "./system.ts";
import { createTestHarness, type PostgresTestHarness } from "./testing.ts";
import { transactionOf } from "./transaction.ts";
import { checkViewReadOnly, checkViewsRole, executeViewFind, loadSqlParser, prepareViewFind, SQL_VIEW_FORMAT, type SqlParser, type ViewFindPlan } from "./views.ts";
import { encodeRow, executeInsert, executeRemove, executeReplace, type Row, type WriteDeps } from "./write.ts";

export interface PostgresProvider extends Provider {
  /** The testing harness, with `testing: true` (D244). */
  readonly testing?: PostgresTestHarness;
  capabilities(): ProviderCapabilities;
  listCollections(ctx: Ctx): Promise<string[]>;
  createCollection(slug: string, ctx: Ctx): Promise<CollectionInfo>;
  dropEmptyCollection(slug: string, ctx: Ctx): Promise<boolean>;
}

const BRAND = Symbol("@crud-api/postgres prepared");

/** The default codec of `@ecson/core`, when the primitive's context has none (design 6.4). */
const DEFAULT_CODEC: Codec = createCodec();

interface PostgresPrepared extends Prepared {
  readonly [BRAND]: true;
  /** D229: the catalog snapshot `prepare` used; `execute` checks the table still matches it. */
  readonly catalog: Catalog;
  /** findByIds, remove: the canonical Resource IDs looked up, without repetitions, in request order. */
  readonly ids?: readonly ResourceId[];
  /** findByIds, remove: the statement. */
  readonly statement?: Statement;
  /** insert: the rows in request order; replace: the one row. */
  readonly rows?: readonly Row[];
  /** replace: the canonical target ID. */
  readonly target?: ResourceId;
  /** find: the plan (D238, D239). */
  readonly find?: FindPlan;
  /** find with a View: the View checked and the page (D243). */
  readonly view?: ViewFindPlan;
}

/** applySchema: the columns the schema describes (D242); no catalog snapshot, `execute` reads it under the lock. */
interface SchemaPrepared extends Prepared {
  readonly [BRAND]: true;
  readonly schemaPlan: SchemaPlan;
}

const codecOf = (ctx: PrepareCtx | ExecCtx): Codec => ctx.codec ?? DEFAULT_CODEC;

/**
 * Creates a provider over the tables of `options.schema` (default `public`). Checks that the server stores UTF-8
 * (D230) and that the schema exists; the pool stays the caller's. With Views (D243, unless `views: false`), loads the
 * SQL parser and checks the views pool's role (`checkViewsRole`).
 */
export async function createPostgresProvider(options: PostgresProviderOptions): Promise<PostgresProvider> {
  const settings = resolveOptions(options);
  const pool = options.pool;
  const { rows } = await run(pool, {
    text: "SELECT current_setting('server_encoding'), EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = $1), current_database()",
    values: [settings.schema],
  });
  if (rows[0]?.[0] !== "UTF8") throw new RangeError(`the database encoding is ${String(rows[0]?.[0])}: the provider stores strings as UTF-8 only (D230)`);
  if (rows[0]?.[1] !== "t") throw new RangeError(`the schema ${JSON.stringify(settings.schema)} does not exist`);
  const capabilities = capabilitiesOf(options, settings);
  // D243: the parser, loaded once so that `prepare` parses synchronously, and the role Views run as.
  const viewsPool = settings.views === null ? undefined : ((options.views === false ? undefined : options.views?.pool) ?? pool);
  let parser: SqlParser | undefined;
  if (settings.views !== null && viewsPool !== undefined) {
    parser = await loadSqlParser();
    await checkViewsRole(viewsPool, String(rows[0]?.[2]), settings.views.allowSuperuser);
  }
  const { nativeTypes, failWrites } = settings;
  // D235, D320: the `_meta` composite types, created idempotently unless `setup: false`, then checked (shape and OID).
  if (settings.setup) await setupPostgresCollections(pool, { schema: settings.schema, features: ["metadata"] });
  const meta = await inspectMeta(pool, settings.schema);
  /** The Server's codec, from the context of the last executed primitive (design 6.4), for the testing harness. */
  let serverCodec: Codec = DEFAULT_CODEC;
  /** D241: the fixed catalogs of the system tables, by name (pure, so kept once built). */
  const systemCatalogs = new Map<string, Catalog>();
  const deps: CollectionsDeps = { pool, schema: settings.schema, catalogs: new Map<string, Catalog>(), ...(meta === undefined ? {} : { meta }), metaColumn: settings.metaColumn };

  // ---- prepare: pure, synchronous, no I/O; reads the request, the options and the catalog snapshot only ----

  /**
   * D229: the snapshot of the request's table. Without one, an `insert` with implicit creation on prepares against the
   * table implicit creation will make (the core prepares before creating, D51); any other request is a caller error,
   * since the core always calls `collection()` first.
   */
  function snapshotOf(request: PrimitiveRequest): Catalog {
    // D241: the extensions call the primitives of a system Collection without `collection()`; its table has a fixed shape.
    if (isSystemTable(request.collection, settings.systemCollections)) {
      let system = systemCatalogs.get(request.collection);
      if (system === undefined) systemCatalogs.set(request.collection, (system = systemCatalog(settings.schema, request.collection, meta, settings.metaColumn)));
      return system;
    }
    const catalog = deps.catalogs.get(request.collection);
    if (catalog !== undefined) return catalog;
    if (request.kind === "insert" && settings.implicitCollections) return implicitCatalog(settings.schema, request.collection, meta, settings.metaColumn);
    throw new TypeError(`prepare: the Collection ${request.collection} was not loaded (call collection() first)`);
  }

  function prepare(request: PrimitiveRequest, ctx: PrepareCtx): Prepared {
    const codec = codecOf(ctx);
    // D242: the dry run of the own schema; the table's catalog is read under the lock in `execute`.
    if (request.kind === "applySchema") return Object.freeze({ [BRAND]: true as const, request, schemaPlan: planSchema(request) }) satisfies SchemaPrepared;
    const catalog = snapshotOf(request);
    const key = assertKey(request.key, catalog); // D236: a table without a usable key fails before anything else
    const base = { [BRAND]: true as const, request, catalog };
    switch (request.kind) {
      case "find":
        // D243: a View in `application/sql`, checked here and described by PostgreSQL in `execute`.
        if (request.view !== undefined && settings.views !== null && parser !== undefined) {
          const views = { parser, schema: settings.schema, functions: settings.views.functions, timeoutMs: settings.views.timeoutMs, capabilities, sortInMemoryLimit: settings.sortInMemoryLimit };
          return Object.freeze({ ...base, view: prepareViewFind(request, codec, meta === undefined ? views : { ...views, meta }) });
        }
        // Filters through `@unquery/postgres` (D56, D207), sorting and pages with D238 and D239.
        return Object.freeze({ ...base, find: prepareFind(request, catalog, codec, { name: settings.name, capabilities, sortInMemoryLimit: settings.sortInMemoryLimit }) });
      case "findByIds": {
        const found = lookup(request.ids, catalog, key, codec);
        const columns = selectedColumns(catalog, settings.projection ? request.projection : null);
        return Object.freeze({ ...base, ids: Object.freeze(found.ids), statement: findByIdsStatement(catalog, columns, found.texts) });
      }
      case "remove": {
        const found = lookup(request.ids, catalog, key, codec);
        const params = new Params();
        const where = keyCondition(catalog, found.texts, params);
        return Object.freeze({ ...base, ids: Object.freeze(found.ids), statement: { text: `DELETE FROM ${catalog.qualified} WHERE ${where} RETURNING *`, values: params.values } });
      }
      case "insert": {
        const warnings: Warning[] = [];
        const rows = request.resources.map((resource) => encodeRow(resource, catalog, key, nativeTypes, codec, warnings));
        // REPR_DOWNGRADE: reported in `prepare`, so that the strict policy runs before any write (design 6.1).
        for (const warning of warnings) ctx.warn(warning);
        return Object.freeze({ ...base, rows: Object.freeze(rows) });
      }
      case "replace": {
        if (request.ifVersion !== undefined) throw new CrudError("UNSUPPORTED", "conditional writes are not supported (capabilities.conditionalWrite)");
        const target = canonicalId(request.id, key, { codec });
        const own = idOf(request.resource, key, { codec });
        if (own !== undefined && own !== target) throw new TypeError(`replace: the Resource ID ${own} differs from the target ${request.id}`);
        const resource = own === undefined ? setKey(request.resource, key, target, { codec }) : request.resource;
        const warnings: Warning[] = [];
        const row = encodeRow(resource, catalog, key, nativeTypes, codec, warnings);
        for (const warning of warnings) ctx.warn(warning);
        return Object.freeze({ ...base, rows: Object.freeze([row]), target });
      }
      default:
        throw new TypeError(`unknown primitive ${String((request as { kind?: unknown }).kind)}`);
    }
  }

  // ---- execute: I/O, inside the caller's transaction (`scope`, a `transaction(fn)`) or one of its own ----

  /** D241: what a primitive other than insert gives on a system table not created yet. */
  function absentResult(p: PostgresPrepared): PrimitiveResult {
    switch (p.request.kind) {
      case "find":
        return emptyFindResult(p.find as FindPlan);
      case "findByIds":
        return { kind: "findByIds", resources: [] };
      case "remove":
        return { kind: "remove", removed: 0 };
      case "replace":
        throw notFound(p.target as ResourceId);
      default:
        throw new TypeError(`execute: the primitive ${p.request.kind} on an absent system table`);
    }
  }

  async function executeOn(prepared: Prepared, ctx: ExecCtx, scope?: Scope): Promise<PrimitiveResult> {
    if (!(prepared as Partial<PostgresPrepared>)[BRAND]) throw new TypeError("execute: the prepared request does not come from this provider");
    ctx.signal?.throwIfAborted();
    const codec = codecOf(ctx);
    serverCodec = codec; // the testing harness reads and writes with the Server's codec, as memory's
    if (prepared.request.kind === "applySchema") {
      const request = prepared.request;
      // SCHEMA_SOURCE_APPLY (D148): the DDL and the `@schema` Resource change together only inside one transaction.
      if (scope === undefined) throw new CrudError("UNSUPPORTED", `the schema of ${request.collection} changes only inside a transaction, with its @schema Resource`, { rule: "SCHEMA_SOURCE_APPLY" });
      try {
        await inTransaction(pool, scope, "write", (client) => executeSchemaPlan(client, request, (prepared as SchemaPrepared).schemaPlan, { collections: deps, codec }));
      } catch (error) {
        throw transactionError(error);
      }
      return { kind: "applySchema" };
    }
    const p = prepared as PostgresPrepared;
    const request = p.request;
    // D243: a View runs on the views pool, in its own read-only snapshot, also inside a caller's transaction.
    if (p.view !== undefined) {
      return executeViewFind(p.view, ctx, codec, { pool: viewsPool as Pool, operators: capabilities.operators, name: settings.name, ...(meta === undefined ? {} : { meta }) });
    }
    const write = request.kind === "insert" || request.kind === "replace" || request.kind === "remove";
    // D239: a find that reads more than once sees one snapshot; inside a caller's transaction (REPEATABLE READ, D240) it is that one's.
    const access: Access = write ? "write" : p.find !== undefined && readsSeveralTimes(p.find) ? "snapshot" : "read";
    const writeDeps = (req: WriteRequest): WriteDeps => ({
      codec,
      key: request.key,
      fail: (resource: Resource) => {
        const error = failWrites?.(req, resource);
        if (error !== undefined) throw error;
      },
      ...(ctx.progress === undefined ? {} : { progress: (done: number, total: number) => ctx.progress?.(done, total) }),
      read: readFormOf(p.catalog),
    });
    try {
      return await inTransaction(pool, scope, access, async (client: ClientBase): Promise<PrimitiveResult> => {
        if (p.catalog.system) {
          // D241: created on the first insert, in this transaction; read (or written otherwise) as empty before.
          if (request.kind === "insert") await createSystemTable(client, p.catalog);
          else if (!(await tableExists(client, p.catalog))) return absentResult(p);
        }
        // D229; inside a caller's transaction the snapshot may predate the lock (D240), so the columns are checked as current.
        await lockAndCheck(client, p.catalog, write ? "ROW EXCLUSIVE" : "ACCESS SHARE", scope !== undefined);
        switch (request.kind) {
          case "find":
            return executeFind(client, p.find as FindPlan, ctx, codec);
          case "findByIds": {
            const projection = settings.projection ? request.projection : null;
            return { kind: "findByIds", resources: await executeFindByIds(client, p.statement as Statement, p.ids ?? [], request.key, projection, codec, readFormOf(p.catalog)) };
          }
          case "insert":
            return { kind: "insert", resources: await executeInsert(client, p.catalog, p.rows ?? [], writeDeps(request)) };
          case "replace":
            return { kind: "replace", resource: await executeReplace(client, p.catalog, (p.rows as readonly Row[])[0] as Row, p.target as ResourceId, writeDeps(request)) };
          case "remove":
            return { kind: "remove", removed: await executeRemove(client, p.catalog, p.statement as Statement, p.ids ?? [], { ...writeDeps(request), checks: failWrites !== undefined }) };
          default:
            throw new TypeError(`execute: the primitive ${String((request as { kind?: unknown }).kind)} is not supported`);
        }
      });
    } catch (error) {
      throw transactionError(error);
    }
  }

  const provider: PostgresProvider = {
    name: settings.name,
    capabilities: () => capabilities,

    async collection(slug: string, ctx: Ctx): Promise<CollectionInfo | null> {
      ctx.signal?.throwIfAborted();
      if (isSystemTable(slug, settings.systemCollections)) {
        checkTableName(slug); // D241: 63 bytes, as its table name
        return systemInfo(slug);
      }
      const info = await collectionOf(deps, slug);
      // D320: `autoSetup` gives a table without `_meta` the column on first use (once the types exist), then reloads it.
      if (info !== null && settings.autoSetup && meta !== undefined && deps.catalogs.get(slug)?.hasMeta === false) {
        try {
          const result = await setupPostgresCollections(pool, { schema: settings.schema, tables: [slug], features: ["metadata"] });
          if (result.added.length > 0) return collectionOf(deps, slug);
        } catch (error) {
          throw new Error(`autoSetup could not add the _meta column to ${qualified(settings.schema, slug)}: ${error instanceof Error ? error.message : String(error)}; run "${setupCommand(settings.schema, [slug], ["metadata"])}" with a role that owns the table`, { cause: error });
        }
      }
      return info;
    },

    async listCollections(ctx: Ctx): Promise<string[]> {
      ctx.signal?.throwIfAborted();
      return listCollections(deps);
    },

    // Decision: always available and idempotent, as `@crud-api/memory` (explicit creation, used by the Schema
    // extension); the core calls it for COLLECTION_CREATE_IMPLICIT only when `implicitCollections`.
    async createCollection(slug: string, ctx: Ctx): Promise<CollectionInfo> {
      ctx.signal?.throwIfAborted();
      return createCollection(deps, slug);
    },

    async dropEmptyCollection(slug: string, ctx: Ctx): Promise<boolean> {
      ctx.signal?.throwIfAborted();
      return dropEmptyCollection(deps, slug);
    },

    prepare,

    // VIEW_QUERY_READ_ONLY (S110): a query that may change data is refused when the View is written; `prepare` checks
    // the rendered View again, with every check of D243.
    checkViewQuery(format: string, query: RenderedQuery): void {
      if (format !== SQL_VIEW_FORMAT || settings.views === null || parser === undefined) return;
      checkViewReadOnly(query, DEFAULT_CODEC, { parser, schema: settings.schema, functions: settings.views.functions });
    },

    execute: (prepared: Prepared, ctx: ExecCtx): Promise<PrimitiveResult> => executeOn(prepared, ctx),

    // D242: every table has its own schema, written through the Schema extension with transactional DDL.
    schema: schemaHooks(deps, nativeTypes),
    // D270 (SCHEMA_COLLATION_SOURCE): the three UnQuery named collations (expressions) and every `postgres:<name>`.
    acceptsCollation,
  };
  if (options.testing === true) {
    (provider as { testing?: PostgresTestHarness }).testing = createTestHarness({ pool, collections: deps, native: nativeTypes, systemCollections: settings.systemCollections, codec: () => serverCodec });
  }
  // D240: WRITE_ATOMIC_TRANSACTIONAL, unless `transactions: false`, which removes it as memory's option does.
  if (settings.transactions) {
    provider.transaction = transactionOf({ pool, prepare, execute: executeOn, createCollection: (slug, scope) => createCollection(deps, slug, scope) });
  }
  return provider;
}
