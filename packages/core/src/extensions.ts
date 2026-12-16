// Extensions plugged into the engine (design section 7): the interface and the registry built at server construction.
import type { Codec } from "@ecson/core";
import type { Filter } from "@unquery/core";
import type { FieldListItem } from "./field-list.ts";
import type { CrudError } from "./errors.ts";
import { isSlug } from "./ids.ts";
import type { ExecutionSupport } from "./negotiation.ts";
import type { OperationRequest, OperationResult, ResultMeta } from "./operation.ts";
import type { CollationResolver, CollectionInfo, Provider, ProviderCapabilities, RenderedQuery } from "./provider.ts";
import { OPERATIONS, type OperationName, type Projection, type Representation, type Resource, type ResourceId, type SortPath } from "./types.ts";
import { CodeRegistry, type Warning } from "./warnings.ts";

/** D155: the extra list operations the hook points know (the members of OperationName that are not Base ones). */
const EXTRA_OPERATIONS: readonly string[] = Object.freeze(["listByView"]);

/**
 * The context of an extension hook: Warnings go to the sink of the operation (WARN_EXTENSION_CODES); the clock and the
 * codec are the Server's, and `principal` is the Client's identity as the Protocol adapter or host gave it (D116).
 */
export interface HookCtx {
  warn(warning: Warning): void;
  /**
   * Reports the Warning unless one with the same code and members (the message aside) was already reported in the
   * operation, so that a hook called once per matched Resource reports what the Client sent once (D116).
   */
  warnOnce(warning: Warning): void;
  /** Unix time in milliseconds, from the Server's injected clock. */
  clock(): number;
  /** `request.meta.principal`, undefined when none was given. */
  readonly principal: unknown;
  /** The ECSON codec of the Server (design 6.4). */
  readonly codec: Codec;
  /**
   * The form the data provider stores the Resource in (REPR_DOWNGRADE): values whose ECSON tag is not among its
   * declared `nativeTypes` in their plain JSON form (D128). Pure; the Resource given is not changed.
   */
  stored(resource: Resource): Resource;
  /**
   * The Resources of a Collection of the data provider with the given Resource IDs, in the order asked: `null` for each
   * one that does not exist or whose ID the Collection's key rejects, and `null` for the whole call when the Collection
   * does not exist, is not a Slug or is claimed by an extension (D129). It reads with the operation's I/O (the
   * transaction, inside a write scope), and each distinct Resource is authorized as a `get` of the Client: a refusal
   * fails the operation with ACCESS_DENIED.
   */
  read(collection: string, ids: readonly ResourceId[]): Promise<(Resource | null)[] | null>;
  /**
   * Sets `meta.annotations[name]` of the Result, kept on success only, so that Protocols can describe the Result
   * (HTTP_SCHEMA_DESCRIBEDBY, HTTP_SCHEMA_RAW, MCP_SCHEMA_META; D138).
   */
  annotate(name: string, value: unknown): void;
  /** One map per operation, shared by every hook call of that operation, for per-operation caches (D138). */
  readonly local: Map<string, unknown>;
  /** The Representation the Subject was read in: `request.meta.input`, `ecson` by default (REPR_PLAIN_JSON, D138). */
  readonly input: Representation;
}

/** What `Extension.attach` receives, once, when the Server is built (D138). */
export interface ExtensionEnv {
  /** The data provider. */
  readonly provider: Provider;
  /** The system storage of design 6.10, or null when there is none. */
  readonly system: Provider | null;
  readonly codec: Codec;
  /** The Server's injected clock, Unix time in milliseconds. */
  readonly clock: () => number;
  /** A new UUIDv7 in `uuid-hex`: the Server's generator over its injected clock and random source (ID_UUID, D167). */
  newUuid(): string;
  /** The names of the enabled extensions, in order. */
  readonly extensions: readonly string[];
  /** The enabled extension instance with that name, undefined when none (Views reads Schema's validator; D155). */
  extension(name: string): Extension | undefined;
}

/**
 * Field values an extension reads itself (D138): the predicate accepts the path (Field names and array indexes) of a
 * value whose Field names FIELDS_NAMES and FIELDS_NO_PREFIXES do not check, nor anything inside it.
 */
export type OwnedValues = (path: readonly (string | number)[]) => boolean;

/**
 * A Parameter an extension adds (design 7, "extra Parameters"; D116): recognized by the listed operations, so that it
 * is not reported as PARAM_IGNORED there (PARAM_CUSTOM_UNKNOWN), and passed to the extension's hooks in `params`.
 */
export interface ExtensionParameter {
  readonly name: string;
  readonly operations: readonly OperationName[];
  /** Checks the value in step 6 of design 6.3, before anything is read; throws a CrudError when it is invalid. */
  check?(value: unknown, collection: string): void;
  /**
   * Whether the Parameter exists for the Collection (D138): when false it is not recognized there (PARAM_IGNORED,
   * PARAM_CUSTOM_UNKNOWN), `check` does not run and hooks do not receive it. Absent: every Collection.
   */
  appliesTo?(collection: string): boolean;
}

/** The Parameters of one extension that the request sent, by name (D116). */
export type ExtensionParams = Readonly<Record<string, unknown>>;

/**
 * An operation of the `list` verb an extension adds (design 7, "extra operations"; D155), such as `listByView`: the
 * core runs steps 1 to 6 of design 6.3 as for `list` on a data Collection, `resolve` is step 7 (the Subject), and the
 * `list` composition then runs with the plan combined with the Client's Search Query and Parameters.
 */
export interface ExtensionListOperation {
  /** Never a Base operation, nor declared by two extensions: construction fails (D155). */
  readonly name: OperationName;
  /** Reads the Subject (`request.view`, `request.viewParams`) into a plan; throws a CrudError to fail the operation. */
  resolve(input: ListOperationInput, ctx: HookCtx): Promise<ListPlan>;
}

/** What `ExtensionListOperation.resolve` receives (D155). */
export interface ListOperationInput {
  readonly operation: OperationName;
  /** A data Collection: a Slug no extension claims, which exists (VIEW_COLLECTION, S79). */
  readonly collection: string;
  readonly info: CollectionInfo;
  readonly request: OperationRequest;
  /** The extension's own Parameters the request sent. */
  readonly params: ExtensionParams;
  /** The data provider's capabilities, such as `queryFormats` and `nativeCombination`. */
  readonly caps: ProviderCapabilities;
}

/**
 * What a list operation runs (D155), combined by the core with the Client's Search Query, Sorting and Projection:
 * `filter` and-ed before the Client's (VIEW_COMBO_QUERY), or `native`, a rendered query in a format the provider
 * declared (`find` with `view`); `sort` before the Client's keys (VIEW_COMBO_SORT); `projection` intersected with the
 * Client's (VIEW_COMBO_FIELDS).
 */
export interface ListPlan {
  readonly filter: Filter | null;
  readonly native?: { readonly format: string; readonly query: RenderedQuery };
  readonly sort: readonly FieldListItem<SortPath>[];
  readonly projection: Projection | null;
}

/**
 * An extension of the Base Specification (design 7): a factory result passed to `createCrudServer`. Phase 2 offers
 * `beforeWrite` and `afterRead`, phase 7 (Metadata) Parameters and `precondition` (D116), phase 9 (Schema) reserved
 * providers, `attach` and owned values (D138), phase 10 (Views) extra list operations (D155), phase 11 (Async) the
 * execution mode (D167).
 */
export interface Extension {
  /** Unique name, such as `metadata`. */
  readonly name: string;
  /** Specification name declared in META_CRUD_SPECS, such as `metadata`. */
  readonly spec: string;
  /** Versions of that specification the extension implements (META_CRUD_SPECS). */
  readonly versions: readonly string[];
  /** Names of the extensions this one needs (Schema needs Metadata, `schema/spec.yaml`). */
  readonly requires?: readonly string[];
  /**
   * Names of extensions that, when enabled too, must come after this one in `extensions`, so their hooks see what this
   * one's hooks change (Relationships before Metadata, whose hash covers the stored Resource); construction fails
   * otherwise (D137).
   */
  readonly before?: readonly string[];
  /** Needs the system storage of design 6.10 (Schema, Views, Async). */
  readonly needsSystemStorage?: boolean;
  /** Reserved Fields this extension defines and handles (FIELDS_EXTENSION_RESERVED), such as `_meta`. */
  readonly reservedFields?: readonly string[];
  /**
   * Reserved Collection names this extension handles (design 6.3 step 4): exact names such as `@schema`, or a
   * pattern `*\/@views` where `*` stands for any Slug.
   */
  readonly reservedCollections?: readonly string[];
  /**
   * The provider that serves a reserved Collection this extension claims (D138): the whole operation runs with it, its
   * capabilities and its transactions, and every hook runs as for a data Collection. Undefined keeps the Collection
   * UNSUPPORTED (D62).
   */
  reservedProvider?(collection: string): Provider | undefined;
  /** Called once by `createCrudServer` after the system storage is resolved; throwing stops the Server (D138). */
  attach?(env: ExtensionEnv): void;
  /** Error codes of the extension (ERROR_EXTENSION_CODES: never a Base code). */
  readonly errorCodes?: readonly string[];
  /** Warning codes of the extension (WARN_EXTENSION_CODES: never a Base code). */
  readonly warningCodes?: readonly string[];
  /** Parameters of the extension (D116). */
  readonly parameters?: readonly ExtensionParameter[];
  /** Operations of the `list` verb the extension adds, such as `listByView` (D155). */
  readonly operations?: readonly ExtensionListOperation[];
  /**
   * Called on each Resource about to be written, with its previous state (null on create, clone, upsert and a write
   * over a placeholder, D138), the extension's Parameters and, for `clone`, the source Resource as stored.
   */
  beforeWrite?(input: BeforeWriteInput, ctx: HookCtx): Resource | Promise<Resource>;
  /**
   * Called with the current state of each Resource a write by ID or by query targets, before anything changes (D116):
   * `patchById`, `replaceById` and `deleteById` call it right after reading the Resource (`current` null when it does
   * not exist, before NOT_FOUND, UPSERT_DENIED and the upsert), and the ByQuery writes with each matched Resource after
   * PARAM_EXPECT_MATCH. Throwing a CrudError fails the operation without writing (Metadata META_DOC_CONDITIONAL).
   */
  precondition?(input: PreconditionInput, ctx: HookCtx): void | Promise<void>;
  /**
   * Called on the Resources read by `get` and `list`, after the provider's projection push-down and before the core's
   * own projection (D74), with the operation and the extension's Parameters (D129).
   */
  afterRead?(input: AfterReadInput, ctx: HookCtx): Resource[] | Promise<Resource[]>;
  /**
   * The Field values this extension reads itself (D138), asked once per write that takes Resources or a patch
   * (`create`, `clone`, `patch*`, `replace*`) after step 6 and before step 7; the predicates of every extension are
   * OR-ed and FIELDS_NAMES and FIELDS_NO_PREFIXES skip what they accept. Null: none. An extension that owns values must
   * not leave invalid names where it does not.
   */
  ownedValues?(input: OwnedValuesInput, ctx: HookCtx): Promise<OwnedValues | null>;
  /**
   * The declared collations of the Fields of a data Collection (Schema `SCHEMA_COLLATION_RESOLVE`, D270), asked once
   * per operation that filters or sorts (`list`, the list operations of extensions, the writes by query) after step 8.
   * Null: this extension declares none. At most one enabled extension answers; the core gives the resolver to the
   * provider with the `find` request and resolves the sort keys with it.
   */
  collation?(input: CollationInput, ctx: HookCtx): Promise<CollationResolver | null>;
  /**
   * The execution mode (design 7 "execution mode", 7.3; D167): which operations may run asynchronously, how one is
   * accepted and how its state is read. At most one enabled extension declares it: construction fails otherwise.
   */
  readonly execution?: ExecutionHook;
}

/**
 * The execution hook (D167). The core negotiates the mode at step 1 (ASYNC_SERVER_MATRIX), runs steps 2 to 8 as for a
 * synchronous call (their failures stay synchronous, S87), then hands the rest of the pipeline to `accept` as `run`.
 */
export interface ExecutionHook {
  /** What the Server supports for this operation (ASYNC_SERVER_MATRIX); called with the request's operation and Collection. */
  support(operation: OperationName, collection: string): ExecutionSupport;
  /**
   * Stores the pending state and schedules `run`; resolves with the pending state once it is retrievable
   * (ASYNC_OPERATION_ID, ASYNC_POLL_PENDING). A failure here is INTERNAL for the Client (D19). `run` executes steps 9
   * to 11 once (a later call resolves the same result) and resolves with exactly the result a synchronous execution
   * gives, failures included; it never rejects. `progress` receives what the provider reports (ASYNC_PROGRESS).
   * `meta` is a copy of the Metadata of the accepted result: the negotiated specifications and representation, the
   * Correlation ID and the Warnings found before the accept, which a failure the hook writes itself (ASYNC_STALLED)
   * carries as the run's result would (D186). It resolves `{ declined }` instead, creating nothing, when the operation
   * is past the Server's limit of operations running at the same time (ASYNC_RUNNING_LIMIT): the core then responds as
   * a sync-only Server for an operation that supports both modes, and fails with `declined` for an async-only one.
   */
  accept(input: {
    readonly request: OperationRequest;
    readonly operation: OperationName;
    readonly collection: string;
    readonly meta: ResultMeta;
    run(progress: (done: number, total?: number) => void): Promise<OperationResult>;
  }): Promise<OperationState | AcceptDeclined>;
  /** The state of an operation; throws CrudError NOT_FOUND target `operation` when unknown, foreign or expired (ASYNC_RETENTION). */
  get(id: string, meta: OperationLookupMeta): Promise<OperationState>;
  /** In-process listener for every change of the state (progress, completion); returns the unsubscribe function (SSE, D172). */
  watch(id: string, listener: (state: OperationState) => void): () => void;
}

/**
 * What `accept` resolves when the operation is past the limit of operations running at the same time
 * (ASYNC_RUNNING_LIMIT): nothing was created, and `declined` is the error of an operation that runs only asynchronously.
 */
export interface AcceptDeclined {
  readonly declined: CrudError;
}

/** Who looks an operation up (D167): the Client's identity and the Correlation ID of the lookup. */
export interface OperationLookupMeta {
  readonly principal?: unknown;
  readonly correlationId?: string;
}

/** The state of an operation that runs asynchronously (design 7.3, D167). Dates are Unix ms from the injected clock. */
export interface OperationState {
  /** The Operation ID, a UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID). */
  readonly id: string;
  readonly status: "pending" | "succeeded" | "failed";
  readonly operation: OperationName;
  readonly collection: string;
  /** Items done and, when known, the total (ASYNC_PROGRESS). */
  readonly progress?: { readonly done: number; readonly total?: number };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly expiresAt?: number;
  /** Suggested polling interval in ms. */
  readonly pollInterval?: number;
  /** When completed: exactly what the synchronous execution returned (ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE). */
  readonly result?: OperationResult;
  /** `meta.asyncContext` of the request: what a Protocol needs to render the state again. */
  readonly context?: unknown;
}

/** What `collation` receives (D270). */
export interface CollationInput {
  readonly operation: OperationName;
  readonly collection: string;
}

/** What `ownedValues` receives (D138). */
export interface OwnedValuesInput {
  readonly operation: OperationName;
  readonly collection: string;
}

/** What `afterRead` receives (D129). */
export interface AfterReadInput {
  readonly operation: OperationName;
  readonly collection: string;
  readonly resources: Resource[];
  /** The extension's own Parameters the request sent. */
  readonly params: ExtensionParams;
  /**
   * The Client's Projection, normalized, or null when none was sent. The core applies it after the hooks (design 6.5);
   * hooks read it to leave alone what it drops, whether or not the provider pushed it down (D129).
   */
  readonly projection: Projection | null;
}

/** What `beforeWrite` receives (D116). */
export interface BeforeWriteInput {
  readonly operation: OperationName;
  readonly collection: string;
  readonly previous: Resource | null;
  readonly next: Resource;
  /** The extension's own Parameters the request sent. */
  readonly params: ExtensionParams;
  /** `clone`: the source Resource as stored, with its canonical Resource ID. */
  readonly source?: { readonly collection: string; readonly id: ResourceId; readonly resource: Resource };
  /** `patchById`, `patchByQuery` and `clone` with a patch: the Client's patch, so hooks know what it touched (D128). */
  readonly patch?: { readonly type: "json-patch"; readonly ops: unknown } | { readonly type: "merge-patch"; readonly doc: unknown };
}

/** What `precondition` receives (D116). */
export interface PreconditionInput {
  readonly operation: OperationName;
  readonly collection: string;
  /** The current state, null when the Resource does not exist. */
  readonly current: Resource | null;
  /** The extension's own Parameters the request sent. */
  readonly params: ExtensionParams;
}

/** The Parameters of `extension` found in `params`, by name. */
function paramsOf(extension: Extension, params: Readonly<Record<string, unknown>>): ExtensionParams {
  const own: Record<string, unknown> = {};
  for (const parameter of extension.parameters ?? []) {
    if (Object.hasOwn(params, parameter.name) && params[parameter.name] !== undefined) own[parameter.name] = params[parameter.name];
  }
  return own;
}

/**
 * Reserved Fields defined by the specifications of the family, with the extension that defines each one
 * (FIELDS_RESERVED, FIELDS_RESERVED_UNSUPPORTED). Only Metadata defines one (`_meta`, Metadata META_FIELD).
 */
export const KNOWN_RESERVED_FIELDS: Readonly<Record<string, string>> = Object.freeze({ _meta: "metadata" });

function matchesReserved(pattern: string, collection: string): boolean {
  if (pattern.startsWith("*/")) {
    const suffix = pattern.slice(1); // "/@views"
    return collection.endsWith(suffix) && isSlug(collection.slice(0, collection.length - suffix.length));
  }
  return pattern === collection;
}

/** The enabled extensions of a server, checked once at construction (design 7). */
export class ExtensionRegistry {
  readonly list: readonly Extension[];
  readonly codes: CodeRegistry;
  /** Reserved Fields handled by an enabled extension: they are kept (FIELDS_RESERVED_UNSUPPORTED does not apply). */
  readonly handledFields: ReadonlySet<string>;
  /** The execution hook of the one enabled extension that declares it (D167), undefined when none. */
  readonly execution: ExecutionHook | undefined;
  readonly #operations = new Map<string, { readonly extension: Extension; readonly operation: ExtensionListOperation }>();

  constructor(extensions: readonly Extension[], codes: CodeRegistry = new CodeRegistry()) {
    const names = new Set<string>();
    for (const extension of extensions) {
      if (typeof extension.name !== "string" || extension.name === "") throw new Error("an extension needs a name");
      if (names.has(extension.name)) throw new Error(`extension ${extension.name} is enabled twice`);
      names.add(extension.name);
    }
    // D167: one execution mode per Server.
    const executing = extensions.filter((e) => e.execution !== undefined);
    if (executing.length > 1) throw new Error(`extensions ${executing.map((e) => e.name).join(" and ")} both declare an execution hook`);
    this.execution = executing[0]?.execution;
    const parameters = new Map<string, string>();
    for (const extension of extensions) {
      for (const parameter of extension.parameters ?? []) {
        const owner = parameters.get(parameter.name);
        if (owner !== undefined) throw new Error(`extensions ${owner} and ${extension.name} both define the Parameter ${parameter.name}`);
        parameters.set(parameter.name, extension.name);
      }
      // D155: an extra operation never replaces a Base operation, and one name has one owner.
      for (const operation of extension.operations ?? []) {
        if (OPERATIONS.includes(operation.name)) throw new Error(`extension ${extension.name} declares the Base operation ${operation.name}`);
        // The hook points know one extra name (OperationName): the Parameters and Subject of another are not defined.
        if (!EXTRA_OPERATIONS.includes(operation.name)) throw new Error(`extension ${extension.name} declares the operation ${operation.name}; the only extra list operation is ${EXTRA_OPERATIONS.join(", ")}`);
        const owner = this.#operations.get(operation.name);
        if (owner !== undefined) throw new Error(`extensions ${owner.extension.name} and ${extension.name} both declare the operation ${operation.name}`);
        this.#operations.set(operation.name, { extension, operation });
      }
      for (const later of extension.before ?? []) {
        const at = extensions.findIndex((e) => e.name === later);
        if (at !== -1 && at < extensions.indexOf(extension)) throw new Error(`extension ${extension.name} must come before extension ${later}`);
      }
      for (const required of extension.requires ?? []) {
        if (!names.has(required)) throw new Error(`extension ${extension.name} requires extension ${required}, which is not enabled`);
      }
      // ERROR_EXTENSION_CODES, WARN_EXTENSION_CODES: CodeRegistry throws when a Base code is reused.
      codes.registerErrorCodes(extension.name, extension.errorCodes ?? []);
      codes.registerWarningCodes(extension.name, extension.warningCodes ?? []);
    }
    this.list = Object.freeze([...extensions]);
    this.codes = codes;
    this.handledFields = new Set(extensions.flatMap((e) => e.reservedFields ?? []));
  }

  get names(): string[] {
    return this.list.map((e) => e.name);
  }

  /** The extension that claims a reserved Collection name (design 6.3 step 4), if any. */
  claimant(collection: string): Extension | undefined {
    return this.list.find((e) => (e.reservedCollections ?? []).some((pattern) => matchesReserved(pattern, collection)));
  }

  /** Whether an enabled extension declares `operation` as an operation of the `list` verb (D155). */
  isListOperation(operation: OperationName): boolean {
    return this.#operations.has(operation);
  }

  /**
   * The Parameters of the enabled extensions that `operation` recognizes (D116) on `collection` (`appliesTo`, D138); an
   * extension list operation also recognizes those of `list` (S81, D155).
   */
  parametersFor(operation: OperationName, collection: string): ExtensionParameter[] {
    const asList = this.#operations.has(operation);
    const listed = (p: ExtensionParameter) => p.operations.includes(operation) || (asList && p.operations.includes("list"));
    return this.list.flatMap((e) => (e.parameters ?? []).filter((p) => listed(p) && (p.appliesTo === undefined || p.appliesTo(collection))));
  }

  /**
   * Step 7 of an extension list operation: its owner's `resolve`, with the owner's own Parameters among those step 6
   * recognized and checked for the operation and Collection (D116, D138, D155).
   */
  async resolveList(input: ListOperationInput, ctx: HookCtx): Promise<ListPlan> {
    const entry = this.#operations.get(input.operation);
    if (entry === undefined) throw new Error(`no extension declares the operation ${input.operation}`);
    return entry.operation.resolve({ ...input, params: paramsOf(entry.extension, input.params) }, ctx);
  }

  /** The declared collations of a Collection: the answer of the one extension that gives one, else null (D270). */
  async collation(input: CollationInput, ctx: HookCtx): Promise<CollationResolver | null> {
    let found: CollationResolver | null = null;
    for (const extension of this.list) {
      const resolver = extension.collation === undefined ? null : await extension.collation(input, ctx);
      if (resolver === null) continue;
      if (found !== null) throw new Error(`two extensions declare the collations of ${input.collection}`);
      found = resolver;
    }
    return found;
  }

  /** The `ownedValues` predicates of every extension, OR-ed; null when none owns anything (D138). */
  async ownedValues(input: OwnedValuesInput, ctx: HookCtx): Promise<OwnedValues | null> {
    const predicates: OwnedValues[] = [];
    for (const extension of this.list) {
      const owned = extension.ownedValues === undefined ? null : await extension.ownedValues(input, ctx);
      if (owned !== null) predicates.push(owned);
    }
    if (predicates.length === 0) return null;
    return predicates.length === 1 ? (predicates[0] as OwnedValues) : (path) => predicates.some((owned) => owned(path));
  }

  /**
   * Runs every `beforeWrite` hook in the order of the extensions; `params` holds the Parameters of every extension, and
   * each hook gets its own.
   */
  async beforeWrite(
    input: Omit<BeforeWriteInput, "params"> & { readonly params?: Readonly<Record<string, unknown>> },
    ctx: HookCtx,
  ): Promise<Resource> {
    const { params = {}, ...rest } = input;
    let next = input.next;
    for (const extension of this.list) {
      if (extension.beforeWrite !== undefined) next = await extension.beforeWrite({ ...rest, next, params: paramsOf(extension, params) }, ctx);
    }
    return next;
  }

  /** Runs every `precondition` hook in the order of the extensions (D116). */
  async precondition(input: Omit<PreconditionInput, "params"> & { readonly params?: Readonly<Record<string, unknown>> }, ctx: HookCtx): Promise<void> {
    const { params = {}, ...rest } = input;
    for (const extension of this.list) {
      if (extension.precondition !== undefined) await extension.precondition({ ...rest, params: paramsOf(extension, params) }, ctx);
    }
  }

  /** Runs every `afterRead` hook in the order of the extensions; each hook gets its own Parameters (D129). */
  async afterRead(
    input: Omit<AfterReadInput, "params" | "projection"> & { readonly params?: Readonly<Record<string, unknown>>; readonly projection?: Projection | null },
    ctx: HookCtx,
  ): Promise<Resource[]> {
    const { params = {}, projection = null, ...rest } = input;
    let current = input.resources;
    for (const extension of this.list) {
      if (extension.afterRead !== undefined) current = await extension.afterRead({ ...rest, resources: current, params: paramsOf(extension, params), projection }, ctx);
    }
    return current;
  }
}
