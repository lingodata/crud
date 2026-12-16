// The Schema extension (specs/schema, design 7.4): a JSON Schema per Collection, kept as the Resources of the reserved
// Collection `@schema` (D139, D140).
import { CrudError, type Extension, type ExtensionEnv, type ExtensionParameter, type Provider } from "@crud-api/core";
import { collationResolver } from "./collation.ts";
import { SCHEMA_COLLECTION, schemaProvider, type SchemaEnv } from "./collection.ts";
import { readSchema } from "./reads.ts";
import { ownedByRegistered, validateWrite } from "./validate.ts";
import { ajvValidator, type SchemaValidator } from "./validator.ts";
import { checkDelete, ownsSchema, writeSchema } from "./writes.ts";

/** The specification version this package implements. */
export const SCHEMA_VERSION = "0.4.0";

/** Options of `schema()` (D139). */
export interface SchemaOptions {
  /** The JSON Schema validator (D143); default `ajvValidator()`. */
  readonly validator?: SchemaValidator;
  /** SCHEMA_FORCED_STRICT: every schema is stored with `validation: strict` (D148); default false. */
  readonly forceStrict?: boolean;
}

const OPTION_NAMES: ReadonlySet<string> = new Set(["validator", "forceStrict"]);

function checkOptions(options: unknown): asserts options is SchemaOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) throw new TypeError("schema(): options must be an object");
  for (const name of Object.keys(options)) if (!OPTION_NAMES.has(name)) throw new TypeError(`schema(): unknown option ${name}`);
  const { validator, forceStrict } = options as Record<string, unknown>;
  if (validator !== undefined) {
    const v = validator as Partial<SchemaValidator> | null;
    if (typeof v !== "object" || v === null || typeof v.checkSchema !== "function" || typeof v.compile !== "function") {
      throw new TypeError("schema(): validator must have the methods checkSchema and compile (SchemaValidator)");
    }
    if (v.regExp !== undefined && typeof v.regExp !== "function") throw new TypeError("schema(): validator.regExp must be a function (pattern, flags) => RegExpLike");
  }
  if (forceStrict !== undefined && typeof forceStrict !== "boolean") throw new TypeError("schema(): forceStrict must be a boolean");
}

const onSchema = (collection: string): boolean => collection === SCHEMA_COLLECTION;

/**
 * D146: the "Derive" Parameter of `create` and `replace` (SCHEMA_DERIVE, SCHEMA_DERIVE_COLLECTION). It is recognized on every Collection, and
 * sent (`false` included) with a Collection other than `@schema` it fails with `INVALID_INPUT` (S63).
 */
const DERIVE: ExtensionParameter = Object.freeze({
  name: "derive",
  operations: Object.freeze(["create", "replaceById", "replaceByQuery"] as const),
  check(value: unknown, collection: string): void {
    if (!onSchema(collection)) throw new CrudError("INVALID_INPUT", `derive applies only to the ${SCHEMA_COLLECTION} Collection, not ${collection}`, { rule: "SCHEMA_DERIVE_COLLECTION" });
    if (typeof value !== "boolean") throw new CrudError("INVALID_INPUT", "derive must be a boolean", { rule: "SCHEMA_DERIVE" });
  },
});

/** D144: the compiled schemas of a read on `@schema`, as an annotation; set by Protocols (HTTP_SCHEMA_RAW, MCP_SCHEMA_INPUT). */
const COMPILED: ExtensionParameter = Object.freeze({
  name: "compiled",
  operations: Object.freeze(["get", "list"] as const),
  check(value: unknown): void {
    if (value !== true) throw new CrudError("INVALID_INPUT", "compiled can only be true");
  },
  appliesTo: onSchema,
});

/**
 * The Schema extension: pass it to `createCrudServer({ extensions: [schema(), metadata()] })`, before Relationships
 * and Metadata (D139). It needs the system storage of design 6.10 and a data provider that lists its Collections
 * (SCHEMA_LIST_ALL). One instance serves one Server.
 */
export function schema(options: SchemaOptions = {}): Extension & { readonly validator: SchemaValidator } {
  checkOptions(options);
  const validator = options.validator ?? ajvValidator();
  const forceStrict = options.forceStrict ?? false;
  let env: SchemaEnv | undefined;
  let virtual: Provider | undefined;
  const attached = (): SchemaEnv => {
    if (env === undefined) throw new Error("the schema extension is not attached to a Server");
    return env;
  };
  return {
    name: "schema",
    spec: "schema",
    versions: [SCHEMA_VERSION],
    requires: ["metadata"],
    // Schema converts values (to `Rel` among others) before Relationships strips `data`, and Metadata hashes the
    // converted stored form (D139).
    before: ["relationships", "metadata"],
    needsSystemStorage: true,
    reservedCollections: [SCHEMA_COLLECTION],
    errorCodes: ["SCHEMA_INCOMPATIBLE"],
    warningCodes: ["SCHEMA_VIOLATION", "VALIDATION_FORCED"],
    parameters: [DERIVE, COMPILED],
    validator,
    attach(server: ExtensionEnv): void {
      if (env !== undefined) throw new Error("this schema extension is already attached to a Server: create one per Server");
      if (server.system === null) throw new Error("the schema extension needs the system storage of design 6.10");
      if (server.provider.listCollections === undefined) {
        throw new Error(`the schema extension needs a data provider that lists its Collections (SCHEMA_LIST_ALL); ${server.provider.name} has no listCollections`);
      }
      env = Object.freeze({ provider: server.provider, system: server.system, codec: server.codec, forceStrict });
      virtual = schemaProvider(env);
    },
    reservedProvider: (collection) => (onSchema(collection) ? virtual : undefined),
    ownedValues: async (input, ctx) => (onSchema(input.collection) ? ownsSchema : ownedByRegistered(attached(), validator, input.collection, ctx)), // D141, D147.1
    beforeWrite: (input, ctx) => (onSchema(input.collection) ? writeSchema(attached(), validator, input, ctx) : validateWrite(attached(), validator, input, ctx)), // D141, D147
    precondition: (input) => checkDelete(attached(), input),
    afterRead: (input, ctx) => readSchema(attached(), input, ctx),
    // D270, SCHEMA_COLLATION_RESOLVE: the collations the registered schema declares, for the filter and the sort.
    collation: (input, ctx) => (onSchema(input.collection) ? Promise.resolve(null) : collationResolver(attached(), input.collection, ctx)),
  };
}
