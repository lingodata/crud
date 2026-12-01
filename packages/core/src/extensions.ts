// Extensions plugged into the engine (design section 7): the interface and the registry built at server construction.
import { isSlug } from "./ids.ts";
import type { OperationName, Resource } from "./types.ts";
import { CodeRegistry, type Warning } from "./warnings.ts";

/** The context of an extension hook: Warnings go to the sink of the operation (WARN_EXTENSION_CODES). */
export interface HookCtx {
  warn(warning: Warning): void;
}

/**
 * An extension of the Base Specification (design 7): a factory result passed to `createCrudServer`. Phase 2 offers
 * the minimum hooks (`beforeWrite`, `afterRead`); later phases add reserved Collection handlers, extra operations and
 * the execution mode.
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
  /** Called on each Resource about to be written, with its previous state (null on create, clone and upsert). */
  beforeWrite?(
    input: { readonly operation: OperationName; readonly collection: string; readonly previous: Resource | null; readonly next: Resource },
    ctx: HookCtx,
  ): Resource | Promise<Resource>;
  /** Called on the Resources read by `get` and `list`, after the provider's projection push-down and before the core's own projection (D74). */
  afterRead?(input: { readonly collection: string; readonly resources: Resource[] }, ctx: HookCtx): Resource[] | Promise<Resource[]>;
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
    for (const extension of extensions) {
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

  /** Runs every `beforeWrite` hook in the order of the extensions. */
  async beforeWrite(input: { operation: OperationName; collection: string; previous: Resource | null; next: Resource }, ctx: HookCtx): Promise<Resource> {
    let next = input.next;
    for (const extension of this.list) {
      if (extension.beforeWrite !== undefined) next = await extension.beforeWrite({ ...input, next }, ctx);
    }
    return next;
  }

  /** Runs every `afterRead` hook in the order of the extensions. */
  async afterRead(collection: string, resources: Resource[], ctx: HookCtx): Promise<Resource[]> {
    let current = resources;
    for (const extension of this.list) {
      if (extension.afterRead !== undefined) current = await extension.afterRead({ collection, resources: current }, ctx);
    }
    return current;
  }
}
