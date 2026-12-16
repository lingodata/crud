// Writes on `@schema`: the checks of a schema Resource (D141), of the written schema (D142), derivation (D146), the
// Collection it describes (D145) and the Data sources with their own schema (D148).
import { CrudError, isPlainObject, isSlug, jsonTree, type BeforeWriteInput, type HookCtx, type OperationName, type OwnedValues, type PreconditionInput, type Resource } from "@crud-api/core";
import { children, compile, EstypeError } from "@estype/core";
import { checkCollations } from "./collation.ts";
import { branchingRecursion } from "./recursion.ts";
import { SCHEMA_COLLECTION, type SchemaEnv } from "./collection.ts";
import type { SchemaValidator } from "./validator.ts";
import { SUPPORTED_DIALECTS } from "./vocabulary.ts";

/** SCHEMA_RESOURCE_FIELDS: the Fields of a schema Resource (`_meta` is Metadata's). */
const FIELDS: ReadonlySet<string> = new Set(["_id", "validation", "schema", "_meta"]);
/** The writes whose Resource a patch produced: their failures are INVALID_PATCH (D141). */
const PATCHES: ReadonlySet<OperationName> = new Set(["patchById", "patchByQuery"]);
const DELETES: ReadonlySet<OperationName> = new Set(["deleteById", "deleteByQuery"]);

/** D141: on `@schema` the extension reads `schema` itself, so `$schema`, `$ref`, `$defs` and `$id` are not FIELDS_NO_PREFIXES. */
export const ownsSchema: OwnedValues = (path) => path[0] === "schema";

type SchemaNode = Record<string, unknown>;

/** Every schema object of a schema, itself included, through the subschema positions of JSON Schema 2020-12. */
function* subschemas(schema: unknown): Generator<SchemaNode> {
  if (!isPlainObject(schema)) return;
  yield schema;
  for (const child of children(schema)) yield* subschemas(child.schema);
}

/** SCHEMA_DIALECT: a supported dialect URI, also with an empty fragment. */
const supported = (dialect: string): boolean => SUPPORTED_DIALECTS.includes(dialect.endsWith("#") ? dialect.slice(0, -1) : dialect);

/**
 * D157.1, steps 1 to 4 and 6 of D142, in this order: the dialect of every `$schema` (SCHEMA_DIALECT, NEGOTIATION), the
 * meta-schema of the dialect and both vocabularies (`rule`), the ESType compilation (`rule`), `refCollection` only with
 * `estype: rel` (SCHEMA_REF_COLLECTION) and the compilation of the ESType result by the validator (`rule`, D143
 * amended). The checks that name a Collection (`_id`, `_meta`) are not here: `checkWrittenSchema` adds them. These
 * failures are INVALID_INPUT, as the rules name it, whatever produced the schema. `rule` is SCHEMA_META_SCHEMA for the
 * Schema extension; another extension that holds schemas (Views, `params` and `schema`) gives its own rule, and the
 * placement failure of `refCollection` then has that rule too.
 */
export function checkSchemaDefinition(schema: unknown, validator: SchemaValidator, rule = "SCHEMA_META_SCHEMA"): void {
  definition(schema, validator, rule, () => {});
}

/** `checkSchemaDefinition`, running `between` after the `refCollection` check and before the validator compiles (D142 order). */
function definition(schema: unknown, validator: SchemaValidator, rule: string, between: () => void): void {
  const placement = rule === "SCHEMA_META_SCHEMA" ? "SCHEMA_REF_COLLECTION" : rule;
  for (const node of subschemas(schema)) {
    const dialect = node.$schema;
    if (typeof dialect === "string" && !supported(dialect)) {
      throw new CrudError("NEGOTIATION", `the schema dialect ${dialect} is not supported`, { rule: "SCHEMA_DIALECT", data: { supported: [...SUPPORTED_DIALECTS] } });
    }
  }
  const errors = validator.checkSchema(schema);
  if (errors.length > 0) {
    throw new CrudError("INVALID_INPUT", `the schema does not conform to its meta-schema: ${errors[0]?.error ?? ""}`, { rule, data: { errors } });
  }
  let compiled: unknown;
  try {
    compiled = compile(schema as Parameters<typeof compile>[0]);
  } catch (error) {
    if (!(error instanceof EstypeError)) throw error;
    throw new CrudError("INVALID_INPUT", `the schema cannot be compiled by ESType: ${error.message}`, {
      rule,
      data: { estypeCode: error.code, path: [...error.path] },
    });
  }
  for (const node of subschemas(schema)) {
    if (Object.hasOwn(node, "refCollection") && node.estype !== "rel") {
      throw new CrudError("INVALID_INPUT", "refCollection is only allowed with estype rel", { rule: placement });
    }
  }
  between();
  // D143 amended: the validator compiles the schema now, so that a schema it cannot compile (an unresolvable `$ref`, an
  // invalid `pattern`, a `$ref` cycle, an `$id` clash) is refused here instead of making its Collection unwritable.
  try {
    validator.compile(compiled);
  } catch (error) {
    // Ajv's MissingRefError keeps the name Error: the class name tells it apart.
    const reason = error instanceof Error ? error.constructor.name || error.name : typeof error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new CrudError("INVALID_INPUT", `the schema cannot be compiled by the validator: ${detail}`, { rule, data: { reason } });
  }
  // D326: a schema whose recursion branches would make every validation exponential in the depth of the value; the
  // schema as written (the converter walks it) and its ESType compilation (the validator runs it) are both checked.
  const problem = branchingRecursion(schema) ?? branchingRecursion(compiled);
  if (problem !== null) {
    throw new CrudError("INVALID_INPUT", `the schema's recursion branches at ${problem.location || "the root"}: checking a value against it would take time exponential in its depth`, {
      rule: rule === "SCHEMA_META_SCHEMA" ? "SCHEMA_RECURSION_BRANCHING" : rule,
      data: { reason: problem.reason, location: problem.location },
    });
  }
}

/**
 * D142, in this order: `checkSchemaDefinition` up to the ESType compilation and `refCollection` (SCHEMA_DIALECT,
 * SCHEMA_META_SCHEMA, SCHEMA_VOCABULARY, SCHEMA_REF_COLLECTION), an explicit type for `_id` (SCHEMA_ID_FIELD, S59, S60),
 * no `_meta` (SCHEMA_NO_META_FIELD) and last the compilation by the validator (SCHEMA_META_SCHEMA, D143 amended).
 */
function checkWrittenSchema(schema: unknown, validator: SchemaValidator): void {
  definition(schema, validator, "SCHEMA_META_SCHEMA", () => {
    const properties = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : undefined;
    const id = properties !== undefined && Object.hasOwn(properties, "_id") ? properties._id : undefined;
    if (!isPlainObject(id) || !Object.hasOwn(id, "type")) {
      throw new CrudError("INVALID_INPUT", "the schema must describe the _id Field with an explicit type (properties._id.type)", { rule: "SCHEMA_ID_FIELD" });
    }
    const required = isPlainObject(schema) && Array.isArray(schema.required) ? schema.required : [];
    if (Object.hasOwn(properties as SchemaNode, "_meta") || required.includes("_meta")) {
      throw new CrudError("INVALID_INPUT", "the schema must not describe the _meta Field", { rule: "SCHEMA_NO_META_FIELD" });
    }
  });
}

/** SCHEMA_DB_TYPE_INFER: top-level properties without `dbType` get the one the Data source infers; a new tree. */
function inferDbTypes(schema: SchemaNode, infer: (field: Readonly<Record<string, unknown>>) => string | undefined): SchemaNode {
  if (!isPlainObject(schema.properties)) return schema;
  const properties: SchemaNode = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    let value = property;
    if (isPlainObject(property) && !Object.hasOwn(property, "dbType")) {
      const dbType = infer(property);
      if (dbType !== undefined) value = { ...property, dbType };
    }
    Object.defineProperty(properties, name, { value, writable: true, enumerable: true, configurable: true });
  }
  return { ...schema, properties };
}

/**
 * `beforeWrite` on `@schema`: the Resource the write stores, `{ _id, validation, schema }` plus Metadata's `_meta`.
 * D141, in this order: `_id` given (SCHEMA_CREATE_ID, SCHEMA_CLONE_ID), a Slug (SCHEMA_COLLECTION), no other Field
 * (SCHEMA_RESOURCE_FIELDS); then the Collection (D145), derivation (D146), `schema` and `validation`
 * (SCHEMA_RESOURCE_FIELDS); then D142 and D148.
 */
export async function writeSchema(env: SchemaEnv, validator: SchemaValidator, input: BeforeWriteInput, ctx: HookCtx): Promise<Resource> {
  const { operation, next } = input;
  const patched = PATCHES.has(operation) || (operation === "clone" && input.patch !== undefined);
  const code = patched ? "INVALID_PATCH" : "INVALID_INPUT";

  // SCHEMA_CREATE_ID, SCHEMA_CLONE_ID: the ID is the Slug of the described Collection, so the Server never makes one.
  if (!Object.hasOwn(next, "_id") || next._id === undefined) {
    const clone = operation === "clone";
    throw new CrudError("INVALID_INPUT", clone ? "clone on @schema needs the Resource ID of the copy, the Slug of the target Collection" : "a schema Resource needs its _id, the Slug of the Collection it describes", {
      rule: clone ? "SCHEMA_CLONE_ID" : "SCHEMA_CREATE_ID",
    });
  }
  const id = next._id;
  if (typeof id !== "string" || !isSlug(id)) {
    throw new CrudError(code, `the _id of a schema Resource must be the Slug of a Collection, not ${JSON.stringify(id)}`, { rule: "SCHEMA_COLLECTION" });
  }
  for (const field of Object.keys(next)) {
    if (!FIELDS.has(field)) throw new CrudError(code, `a schema Resource has no Field ${field} (only _id, validation, schema and _meta)`, { rule: "SCHEMA_RESOURCE_FIELDS" });
  }

  // D145: SCHEMA_COLLECTION_MISSING, unless the data provider creates Collections (SCHEMA_COLLECTION_CREATE, done in
  // the virtual provider's write, D140).
  const { provider } = env;
  if ((await provider.collection(id, {})) === null && !(provider.capabilities().implicitCollections && provider.createCollection !== undefined)) {
    throw new CrudError("NOT_FOUND", `Collection ${id} not found`, { rule: "SCHEMA_COLLECTION_MISSING", target: "collection" });
  }

  // D146: derivation, only when the Client asks for it (SCHEMA_DERIVE_EXPLICIT).
  let value: unknown = next.schema;
  let present = Object.hasOwn(next, "schema");
  if (input.params.derive === true) {
    if (present) throw new CrudError("INVALID_INPUT", "a request with derive must not include schema", { rule: "SCHEMA_DERIVE_NO_SCHEMA" });
    const derived = (await provider.schema?.deriveSchema?.(id, {})) ?? null;
    if (derived === null) throw new CrudError("UNSUPPORTED", `the schema of ${id} cannot be derived from the Data source`, { rule: "SCHEMA_DERIVE_UNSUPPORTED" });
    value = derived;
    present = true;
  }

  // SCHEMA_RESOURCE_FIELDS: `null` is how the Server represents no schema (SCHEMA_NULL), never a value a Client
  // writes; deleting is how a schema is removed. The value becomes a JSON tree without escaping (D141).
  const schema = present ? jsonTree(value, ctx.codec) : undefined;
  if (typeof schema !== "boolean" && !isPlainObject(schema)) {
    throw new CrudError(code, "schema must be a JSON Schema object", { rule: "SCHEMA_RESOURCE_FIELDS" });
  }
  const sent = Object.hasOwn(next, "validation") ? next.validation : undefined;
  if (sent !== undefined && sent !== "strict" && sent !== "lenient") {
    throw new CrudError(code, "validation must be strict or lenient", { rule: "SCHEMA_RESOURCE_FIELDS" });
  }

  checkWrittenSchema(schema, validator); // D142
  checkCollations(schema, provider, id); // SCHEMA_COLLATION_SOURCE (D270): before any store or Data source change

  // D148: Data sources with their own schema.
  const hooks = provider.schema;
  const own = hooks !== undefined && (await hooks.ownSchema(id, {}));
  const atomic = env.system === provider && env.system.capabilities().transactions && env.system.transaction !== undefined;
  // D305: without a shared transaction, a write that leaves the Data source's schema as it is changes one thing only.
  const unchanged = async (): Promise<boolean> => {
    if (hooks?.sourceUnchanged === undefined || schema === undefined) return false;
    const inferred = isPlainObject(schema) ? inferDbTypes(schema, (field) => hooks.inferDbType(field)) : schema;
    return hooks.sourceUnchanged(id, inferred as Readonly<Record<string, unknown>> | boolean, {});
  };
  if (own && !atomic && !(await unchanged())) {
    throw new CrudError("UNSUPPORTED", `the schema of ${id} and the schema of its Data source cannot change together atomically`, { rule: "SCHEMA_SOURCE_APPLY" });
  }
  for (const node of subschemas(schema)) {
    const dbType = node.dbType;
    if (typeof dbType === "string" && hooks?.acceptsDbType(dbType, node) !== true) {
      throw new CrudError("SCHEMA_INCOMPATIBLE", `the Data source does not accept the dbType ${dbType}`, { rule: "SCHEMA_DB_TYPE_CLIENT", data: { dbType } });
    }
  }
  const stored = own && hooks !== undefined && isPlainObject(schema) ? inferDbTypes(schema, (field) => hooks.inferDbType(field)) : schema;
  const forced = own || env.forceStrict; // SCHEMA_FORCED_STRICT
  if (forced && sent === "lenient") {
    ctx.warn({ code: "VALIDATION_FORCED", message: `the schema of ${id} is stored with validation strict`, id });
  }
  const validation = forced ? "strict" : (sent ?? "lenient"); // SCHEMA_VALIDATION_DEFAULT
  return { ...next, validation, schema: stored };
}

/** SCHEMA_SOURCE_DELETE (D148): deleting the schema of a Collection whose Data source has its own schema is UNSUPPORTED. */
export async function checkDelete(env: SchemaEnv, input: PreconditionInput): Promise<void> {
  if (input.collection !== SCHEMA_COLLECTION || !DELETES.has(input.operation) || input.current === null) return;
  const id = input.current._id;
  const hooks = env.provider.schema;
  if (typeof id === "string" && hooks !== undefined && (await hooks.ownSchema(id, {}))) {
    throw new CrudError("UNSUPPORTED", `the Data source of ${id} enforces its own schema, so its schema cannot be deleted`, { rule: "SCHEMA_SOURCE_DELETE" });
  }
}
