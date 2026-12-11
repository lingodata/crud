// The Views extension (specs/views, D156): named, parameterized queries per Collection, kept as the Resources of the
// reserved Collections `<slug>/@views` and executed by `listByView`.
import { CrudError, isPlainObject, isSlug, viewQueryFormats, type Extension, type ExtensionEnv, type ExtensionParameter, type Provider, type Resource } from "@crud-api/core";
import type { SchemaValidator } from "@crud-api/schema";
import { compile } from "@estype/core";
import { slugOf, viewsProvider, type ViewsEnv } from "./collection.ts";
import { resolveView } from "./execute.ts";
import { checkResourceId, normalizeView, ownsViewValues, readOnlyCheck, refuseConfigWrite, writeView, type ViewCheck } from "./writes.ts";

/** The version of the Views specification this package implements. */
export const VIEWS_VERSION = "0.1.0";

/** Options of `views()` (D156). */
export interface ViewsOptions {
  /**
   * Configuration Views, by Collection Slug: read-only View Resources, checked when the Server is built as a write
   * would check them; writes on them are UNSUPPORTED (VIEW_WRITE_UNSUPPORTED). Checks that need the Data source do
   * not run then (D156): a configuration View of a Collection that does not exist is unreachable, and one named like an
   * existing Resource is not detected (new Resources with its name are still refused, VIEW_ID_CONFLICT).
   */
  readonly views?: Readonly<Record<string, readonly Resource[]>>;
}

function checkOptions(options: unknown): asserts options is ViewsOptions {
  if (!isPlainObject(options)) throw new TypeError("views(): options must be an object");
  for (const name of Object.keys(options)) if (name !== "views") throw new TypeError(`views(): unknown option ${name}`);
  const { views } = options;
  if (views === undefined) return;
  if (!isPlainObject(views)) throw new TypeError("views(): views must be an object of View lists by Collection Slug");
  for (const [slug, list] of Object.entries(views)) {
    if (!isSlug(slug)) throw new TypeError(`views(): ${JSON.stringify(slug)} is not the Slug of a Collection`);
    if (!Array.isArray(list) || !list.every((view) => isPlainObject(view))) throw new TypeError(`views(): views.${slug} must be a list of View Resources (objects)`);
  }
}

/** D156: `compiledViews`, the compiled `params` and `schema` of the Views a read on `<slug>/@views` returns; set by Protocols. */
const COMPILED_VIEWS: ExtensionParameter = Object.freeze({
  name: "compiledViews",
  operations: Object.freeze(["get", "list"] as const),
  check(value: unknown): void {
    if (value !== true) throw new CrudError("INVALID_INPUT", "compiledViews can only be true");
  },
  appliesTo: (collection: string) => slugOf(collection) !== undefined,
});

/** Sets an own enumerable member, also one named `__proto__` (a Slug may be). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * D156: the configuration Views checked as written ones (D160); an invalid one stops the Server, naming it. Only the
 * checks without I/O run here (`attach` is synchronous): a configuration View of a Collection that does not exist is
 * unreachable (`<slug>/@views` and `listByView` are NOT_FOUND, target `collection`), and one named like an existing
 * Resource is not detected (see `checkResourceId`).
 */
function configure(options: ViewsOptions, server: ExtensionEnv, validator: SchemaValidator): Map<string, Map<string, Resource>> {
  const checkQuery = readOnlyCheck(server.provider); // VIEW_QUERY_READ_ONLY: pure, so it runs here too (D156)
  const check: ViewCheck = { codec: server.codec, validator, formats: viewQueryFormats(server.provider.capabilities()), ...(checkQuery === undefined ? {} : { checkQuery }) };
  const config = new Map<string, Map<string, Resource>>();
  for (const [slug, list] of Object.entries(options.views ?? {})) {
    const byName = new Map<string, Resource>();
    for (const resource of list) {
      const name = String(resource._id);
      let view: Resource;
      try {
        view = normalizeView(resource, check);
      } catch (error) {
        const reason = error instanceof CrudError ? `${error.message} (${error.rule ?? error.code})` : String(error);
        throw new Error(`views(): the configuration View ${name} of the Collection ${slug} is invalid: ${reason}`, { cause: error });
      }
      if (byName.has(name)) throw new Error(`views(): the Collection ${slug} has two configuration Views named ${name}`);
      byName.set(name, view);
    }
    config.set(slug, byName);
  }
  return config;
}

/**
 * The Views extension: pass it to `createCrudServer({ extensions: [schema(), views(), metadata()] })`. It requires Schema
 * and Metadata and must come before Metadata, whose hash covers the View as stored (D156); its place relative to Schema
 * is free (Schema's validator is read in `attach`). It needs the system storage of design 6.10. One instance serves one
 * Server.
 */
export function views(options: ViewsOptions = {}): Extension {
  checkOptions(options);
  let env: ViewsEnv | undefined;
  let virtual: Provider | undefined;
  const attached = (): ViewsEnv => {
    if (env === undefined) throw new Error("the views extension is not attached to a Server");
    return env;
  };
  return {
    name: "views",
    spec: "views",
    versions: [VIEWS_VERSION],
    requires: ["schema", "metadata"],
    before: ["metadata"],
    needsSystemStorage: true,
    reservedCollections: ["*/@views"],
    parameters: [COMPILED_VIEWS],
    operations: [{ name: "listByView", resolve: async (input, ctx) => resolveView(attached(), input, ctx) }], // D161
    attach(server: ExtensionEnv): void {
      if (env !== undefined) throw new Error("this views extension is already attached to a Server: create one per Server");
      if (server.system === null) throw new Error("the views extension needs the system storage of design 6.10");
      const validator = (server.extension("schema") as { readonly validator?: SchemaValidator } | undefined)?.validator;
      if (validator === undefined) throw new Error("the views extension needs the schema extension (its validator)");
      const config = configure(options, server, validator);
      env = Object.freeze({ provider: server.provider, system: server.system, codec: server.codec, validator, config });
      virtual = viewsProvider(env);
    },
    reservedProvider: (collection) => (slugOf(collection) !== undefined ? virtual : undefined),
    ownedValues: async (input) => (slugOf(input.collection) !== undefined ? ownsViewValues : null), // D160
    beforeWrite: async (input, ctx) => {
      const views = attached();
      if (slugOf(input.collection) !== undefined) return writeView(views, input, ctx); // D160
      return isSlug(input.collection) ? checkResourceId(views, input, ctx) : input.next; // VIEW_ID_CONFLICT, data side
    },
    precondition: (input) => refuseConfigWrite(attached(), input), // VIEW_WRITE_UNSUPPORTED
    afterRead: async (input, ctx) => {
      // D156: `compiledViews`, the ESType compilation of `params` and `schema` of every returned View.
      if (slugOf(input.collection) === undefined || input.params.compiledViews !== true) return input.resources;
      const compiled: Record<string, unknown> = {};
      for (const view of input.resources) {
        if (typeof view._id !== "string") continue;
        const entry: Record<string, unknown> = {};
        for (const field of ["params", "schema"] as const) {
          if (Object.hasOwn(view, field)) entry[field] = compile(view[field] as Parameters<typeof compile>[0]);
        }
        define(compiled, view._id, entry);
      }
      ctx.annotate("compiledViews", compiled);
      return input.resources;
    },
  };
}
