// Extensions plugged into the engine (design section 7): the interface and the registry built at server construction.
import type { Codec } from "@ecson/core";
import { isSlug } from "./ids.ts";
import type { OperationName, Projection, Resource, ResourceId } from "./types.ts";
import { CodeRegistry, type Warning } from "./warnings.ts";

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
}

/**
 * A Parameter an extension adds (design 7, "extra Parameters"; D116): recognized by the listed operations, so that it
 * is not reported as PARAM_IGNORED there (PARAM_CUSTOM_UNKNOWN), and passed to the extension's hooks in `params`.
 */
export interface ExtensionParameter {
  readonly name: string;
  readonly operations: readonly OperationName[];
  /** Checks the value in step 6 of design 6.3, before anything is read; throws a CrudError when it is invalid. */
  check?(value: unknown): void;
}

/** The Parameters of one extension that the request sent, by name (D116). */
export type ExtensionParams = Readonly<Record<string, unknown>>;

/**
 * An extension of the Base Specification (design 7): a factory result passed to `createCrudServer`. Phase 2 offers
 * `beforeWrite` and `afterRead`, phase 7 (Metadata) Parameters and `precondition` (D116); later phases add reserved
 * Collection handlers, extra operations and the execution mode.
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
  /** Error codes of the extension (ERROR_EXTENSION_CODES: never a Base code). */
  readonly errorCodes?: readonly string[];
  /** Warning codes of the extension (WARN_EXTENSION_CODES: never a Base code). */
  readonly warningCodes?: readonly string[];
  /** Parameters of the extension (D116). */
  readonly parameters?: readonly ExtensionParameter[];
  /**
   * Called on each Resource about to be written, with its previous state (null on create, clone and upsert), the
   * extension's Parameters and, for `clone`, the source Resource as stored.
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

  constructor(extensions: readonly Extension[], codes: CodeRegistry = new CodeRegistry()) {
    const names = new Set<string>();
    for (const extension of extensions) {
      if (typeof extension.name !== "string" || extension.name === "") throw new Error("an extension needs a name");
      if (names.has(extension.name)) throw new Error(`extension ${extension.name} is enabled twice`);
      names.add(extension.name);
    }
    const parameters = new Map<string, string>();
    for (const extension of extensions) {
      for (const parameter of extension.parameters ?? []) {
        const owner = parameters.get(parameter.name);
        if (owner !== undefined) throw new Error(`extensions ${owner} and ${extension.name} both define the Parameter ${parameter.name}`);
        parameters.set(parameter.name, extension.name);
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

  /** The Parameters of the enabled extensions that `operation` recognizes (D116). */
  parametersFor(operation: OperationName): ExtensionParameter[] {
    return this.list.flatMap((e) => (e.parameters ?? []).filter((p) => p.operations.includes(operation)));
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
