// The Metadata extension (specs/metadata, design 7.1): the reserved Field `_meta` with version, content hash, events,
// status and provenance, managed by the Server, and conditional writes on the expected hash.
import { cloneValue, CrudError, formatFieldPath, isPlainObject, type BeforeWriteInput, type Extension, type HookCtx, type OperationName, type PreconditionInput, type Resource } from "@crud-api/core";
import { Rel, type Codec } from "@ecson/core";
import { canonicalContent, metaHash, storedMeta } from "./hash.ts";

export interface MetadataOptions {
  /**
   * The `author` of the events a write records (META_EVENT_AUTHOR), from the Client's identity (`request.meta.principal`).
   * Default: the principal when it is a non-empty string, otherwise no `author`.
   */
  author?(principal: unknown): string | undefined;
}

/** The writes the expected hash applies to (META_DOC_CONDITIONAL, HTTP_META_IF_MATCH, MCP_ARGS_PRECONDITIONS). */
const CONDITIONAL: readonly OperationName[] = ["patchById", "patchByQuery", "replaceById", "replaceByQuery", "deleteById", "deleteByQuery"];
const PATCHES: ReadonlySet<OperationName> = new Set(["patchById", "patchByQuery"]);
const EVENT_INPUT = ["reason", "comments"] as const;

/** The specification version this package implements. */
export const METADATA_VERSION = "0.1.0";

const defaultAuthor = (principal: unknown): string | undefined => (typeof principal === "string" && principal !== "" ? principal : undefined);

/** D120: `ifMatch` is one expected hash or a list of them (any listed one matches; an empty list never does). */
function checkIfMatch(value: unknown): void {
  if (typeof value === "string") return;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return;
  throw new CrudError("INVALID_INPUT", "the expected hash (ifMatch) must be a string or a list of strings", { rule: "META_DOC_CONDITIONAL" });
}

/** The Metadata extension: pass it to `createCrudServer({ extensions: [metadata()] })`. */
export function metadata(options: MetadataOptions = {}): Extension {
  const author = options.author ?? defaultAuthor;
  return {
    name: "metadata",
    spec: "metadata",
    versions: [METADATA_VERSION],
    reservedFields: ["_meta"], // META_FIELD
    errorCodes: ["PRECONDITION_FAILED"],
    warningCodes: ["META_IGNORED"],
    parameters: [{ name: "ifMatch", operations: CONDITIONAL, check: checkIfMatch }],
    precondition: (input, ctx) => precondition(input, ctx),
    beforeWrite: (input, ctx) => new MetaWrite(input, ctx, author).run(),
  };
}

/**
 * META_DOC_CONDITIONAL (D120): the expected hash must match the current Resource, computed from its content (so it is
 * exact also for a Resource this extension never wrote). A missing Resource never matches (HTTP_IF_MATCH_MISSING).
 */
function precondition(input: PreconditionInput, ctx: HookCtx): void {
  const expected = input.params.ifMatch as string | readonly string[] | undefined;
  if (expected === undefined) return;
  const list = typeof expected === "string" ? [expected] : expected;
  if (input.current === null) {
    throw new CrudError("PRECONDITION_FAILED", "the Resource does not exist, so it cannot have the expected hash", { rule: "META_DOC_CONDITIONAL" });
  }
  const hash = metaHash(input.current, ctx.codec);
  if (!list.includes(hash)) {
    throw new CrudError("PRECONDITION_FAILED", `the Resource has the hash ${hash}, not the expected one`, { rule: "META_DOC_CONDITIONAL" });
  }
}

type Meta = Record<string, unknown>;
type Path = readonly string[];

/** An own property, never one inherited from the prototype (`__proto__`, `constructor`). */
const own = (o: Meta, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

/** Sets an own enumerable member, also one named `__proto__`. */
function define(target: Meta, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** RFC 6901: the segments of a JSON Pointer, or null when it is not one. */
function pointer(text: unknown): string[] | null {
  if (typeof text !== "string" || (text !== "" && !text.startsWith("/"))) return null;
  return text === "" ? [] : text.slice(1).split("/").map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/**
 * The paths a patch touches (D128): each JSON Patch operation's `path` (and the `from` of `move`, which removes it;
 * `test` changes nothing), and each leaf of a Merge Patch document (a member whose value is not an object, `null`
 * included, which removes it).
 */
function touchedPaths(patch: NonNullable<BeforeWriteInput["patch"]>): Path[] {
  const paths: Path[] = [];
  if (patch.type === "json-patch") {
    for (const op of Array.isArray(patch.ops) ? patch.ops : []) {
      if (!isPlainObject(op) || op.op === "test") continue;
      const path = pointer(op.path);
      if (path !== null) paths.push(path);
      if (op.op === "move") {
        const from = pointer(op.from);
        if (from !== null) paths.push(from);
      }
    }
  } else {
    const walk = (value: unknown, at: Path): void => {
      if (!isPlainObject(value)) {
        paths.push(at);
        return;
      }
      for (const key of Object.keys(value)) walk(value[key], [...at, key]);
    };
    if (isPlainObject(patch.doc)) walk(patch.doc, []);
    else paths.push([]);
  }
  return paths;
}

const isPrefix = (prefix: Path, path: Path): boolean => prefix.length <= path.length && prefix.every((s, i) => s === path[i]);

/** One `beforeWrite` call: the `_meta` of the Resource about to be written. */
class MetaWrite {
  readonly #input: BeforeWriteInput;
  readonly #ctx: HookCtx;
  readonly #author: (principal: unknown) => string | undefined;
  readonly #codec: Codec;
  /** The write creates a Resource: `create`, an upsert or `clone`. */
  readonly #creates: boolean;
  /** What the Client's `_meta` is compared with to know what it sent (D118). */
  readonly #baseline: Meta;
  /**
   * The paths the Client's patch touched (patches and clones; a clone without a patch touched nothing), or null for
   * a Resource sent whole (`create`, `replace`, upserts), D128.
   */
  readonly #touched: readonly Path[] | null;
  /** Type errors come from a patch (INVALID_PATCH) or from a Resource (INVALID_INPUT). */
  readonly #code: "INVALID_INPUT" | "INVALID_PATCH";

  constructor(input: BeforeWriteInput, ctx: HookCtx, author: (principal: unknown) => string | undefined) {
    this.#input = input;
    this.#ctx = ctx;
    this.#author = author;
    this.#codec = ctx.codec;
    this.#creates = input.previous === null;
    this.#baseline = input.operation === "clone" ? storedMeta(input.source?.resource) : storedMeta(input.previous);
    const patched = PATCHES.has(input.operation) || input.operation === "clone";
    this.#touched = patched ? (input.patch === undefined ? [] : touchedPaths(input.patch)) : null;
    this.#code = patched ? "INVALID_PATCH" : "INVALID_INPUT";
  }

  #same(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined) return a === b;
    return this.#codec.stringify(a, { canonical: true }) === this.#codec.stringify(b, { canonical: true });
  }

  /** META_SERVER_MANAGED: an ignored member, reported once per operation (META_IGNORED with its field path). */
  #ignore(path: Path): void {
    const field = formatFieldPath(["_meta", ...path]);
    this.#ctx.warnOnce({ code: "META_IGNORED", message: `the Server manages ${field}: the value sent was ignored`, field });
  }

  /**
   * Whether the Client sent the member at `path` (under `_meta`), whose value is `value` (absent when `present` is
   * false) and whose baseline is `base` (D118, D128). A Resource sent whole sends what differs from the baseline; a
   * missing member is left as it is. A patch sends what it touched at or below the member, even a value equal to the
   * stored one; when it replaced a parent of the member, what differs from the baseline, removals included.
   */
  #sent(path: Path, value: unknown, base: unknown, present: boolean): boolean {
    const touched = this.#touched;
    if (touched === null) return present && !this.#same(value, base);
    const at = ["_meta", ...path];
    if (touched.some((t) => isPrefix(at, t))) return present || base !== undefined;
    if (touched.some((t) => t.length < at.length && isPrefix(t, at))) return present ? !this.#same(value, base) : base !== undefined;
    return false;
  }

  /** The keys whose members may have been sent: the input's, plus the baseline's when a patch may have removed them. */
  #keys(input: Meta, base: Meta): Set<string> {
    return new Set([...Object.keys(input), ...(this.#touched === null ? [] : Object.keys(base))]);
  }

  run(): Resource {
    const { next, previous, operation } = this.#input;
    const present = Object.hasOwn(next, "_meta");
    let input: Meta = {};
    let whole = true;
    if (present && !isPlainObject(next._meta)) {
      // A `_meta` that is not an object is ignored as a whole: nothing in it is read (D118).
      if (this.#sent([], next._meta, this.#input.source?.resource._meta ?? previous?._meta, true)) this.#ignore([]);
      whole = false;
    } else if (present) input = next._meta as Meta;
    const { _meta: _, ...rest } = next;
    const resource: Resource = rest;
    const old = storedMeta(previous);

    // The members the Client sent, top level (D118).
    const sent = new Set<string>();
    if (whole) {
      for (const key of this.#keys(input, this.#baseline)) {
        if (key === "events") continue;
        if (this.#sent([key], own(input, key), own(this.#baseline, key), Object.hasOwn(input, key))) sent.add(key);
      }
    }

    // META_STATUS, META_STATUS_EVENT (D123).
    const oldStatus = this.#creates ? undefined : (own(old, "status") as string | undefined);
    let status = oldStatus;
    if (sent.has("status")) {
      status = own(input, "status") as string | undefined;
      if (status !== undefined) this.#checkStatus(status);
    }
    const statusChanged = status !== undefined && status !== oldStatus;

    // META_DOC_VERSION, META_EVENT_UPDATED (D121): only a write that changes the Resource as stored (D128).
    const stored = this.#ctx.stored(resource);
    const changes =
      this.#creates || status !== oldStatus || canonicalContent(stored, this.#codec) !== canonicalContent(previous as Resource, this.#codec);

    const recorded = new Set<string>();
    if (this.#creates) recorded.add("created");
    else if (changes) recorded.add("updated");
    if (statusChanged) recorded.add(status as string);

    // Provenance (META_ANCESTOR, META_ORIGIN): Client values only on `create` and upserts.
    const provenanceWritable = this.#creates && operation !== "clone";
    for (const key of sent) {
      if (key === "status") continue;
      if ((key === "ancestor" || key === "origin") && provenanceWritable) continue;
      this.#ignore([key]);
    }
    const eventInput = whole ? this.#eventInput(input, recorded) : new Map<string, Meta>();

    if (!changes) {
      // D121: an unchanged Resource keeps its `_meta` as stored (also none).
      return previous !== null && Object.hasOwn(previous, "_meta") ? { ...resource, _meta: cloneValue(previous._meta) } : resource;
    }

    const meta: Meta = {};
    const oldVersion = typeof old.version === "number" && Number.isSafeInteger(old.version) && old.version >= 1 ? old.version : 0;
    meta.version = this.#creates ? 1 : oldVersion + 1;
    meta.hash = metaHash(stored, this.#codec); // META_DOC_HASH: the content as the provider stores it (D128)
    if (status !== undefined) meta.status = status;
    const oldEvents = own(old, "events");
    const events: Meta = !this.#creates && isPlainObject(oldEvents) ? cloneValue(oldEvents) : {};
    const timestamp = new Date(this.#ctx.clock());
    const who = this.#author(this.#ctx.principal);
    for (const name of recorded) {
      const event: Meta = { timestamp };
      if (who !== undefined) event.author = who; // META_EVENT_AUTHOR
      Object.assign(event, eventInput.get(name)); // META_EVENT_COMMENTS
      define(events, name, event); // META_EVENT_CREATED, META_EVENT_UPDATED, META_STATUS_EVENT: replaces the previous one
    }
    meta.events = events;

    if (operation === "clone") {
      // META_ANCESTOR, D122: a collection reference to the source.
      const source = this.#input.source;
      if (source !== undefined) meta.ancestor = new Rel({ collection: source.collection, id: source.id });
    } else if (provenanceWritable) {
      if (sent.has("ancestor") && own(input, "ancestor") !== undefined) meta.ancestor = this.#checkAncestor(own(input, "ancestor"));
      if (sent.has("origin") && own(input, "origin") !== undefined) meta.origin = this.#checkOrigin(own(input, "origin"));
    } else {
      if (own(old, "ancestor") !== undefined) meta.ancestor = cloneValue(own(old, "ancestor"));
      if (own(old, "origin") !== undefined) meta.origin = cloneValue(own(old, "origin"));
    }
    return { ...resource, _meta: meta };
  }

  /**
   * The `reason` and `comments` the Client sent for the events this write records (META_EVENT_COMMENTS); everything
   * else sent under `events` is ignored (META_SERVER_MANAGED, D118).
   */
  #eventInput(input: Meta, recorded: ReadonlySet<string>): Map<string, Meta> {
    const result = new Map<string, Meta>();
    const given = own(input, "events");
    const before = own(this.#baseline, "events");
    if (Object.hasOwn(input, "events") && !isPlainObject(given)) {
      if (this.#sent(["events"], given, before, true)) this.#ignore(["events"]);
      return result;
    }
    const events: Meta = isPlainObject(given) ? given : {};
    const base: Meta = isPlainObject(before) ? before : {};
    for (const name of this.#keys(events, base)) {
      const event = own(events, name);
      const presentEvent = Object.hasOwn(events, name);
      if (!this.#sent(["events", name], event, own(base, name), presentEvent)) continue;
      if (!recorded.has(name) || (presentEvent && !isPlainObject(event))) {
        // A removed event of a recorded name is rebuilt anyway; anything else is the Server's.
        if (!(recorded.has(name) && !presentEvent)) this.#ignore(["events", name]);
        continue;
      }
      const e: Meta = presentEvent ? (event as Meta) : {};
      const b0 = own(base, name);
      const b: Meta = isPlainObject(b0) ? b0 : {};
      const members: Meta = {};
      for (const member of this.#keys(e, b)) {
        const has = Object.hasOwn(e, member);
        if (!this.#sent(["events", name, member], own(e, member), own(b, member), has)) continue;
        if ((EVENT_INPUT as readonly string[]).includes(member)) {
          if (!has || e[member] === undefined) continue; // removed: the new event has none
          if (typeof e[member] !== "string") {
            throw new CrudError(this.#code, `_meta.events.${name}.${member} must be a string`, { rule: "META_EVENT_COMMENTS" });
          }
          members[member] = e[member];
        } else {
          this.#ignore(["events", name, member]);
        }
      }
      result.set(name, members);
    }
    return result;
  }

  /** D123: a status names an event, so it is a valid Field name other than `created` and `updated`. */
  #checkStatus(status: unknown): void {
    if (typeof status !== "string") throw new CrudError(this.#code, "_meta.status must be a string", { rule: "META_STATUS" });
    if (status === "" || status.startsWith("$") || status.startsWith("@")) {
      throw new CrudError(this.#code, `_meta.status ${JSON.stringify(status)} must be a valid Field name, since it names an event`, { rule: "META_STATUS" });
    }
    if (status === "created" || status === "updated") {
      throw new CrudError(this.#code, `_meta.status cannot be ${status}: its event would replace the ${status} event`, { rule: "META_STATUS" });
    }
  }

  /** META_ANCESTOR: an ECSON collection reference. */
  #checkAncestor(value: unknown): Rel {
    if (value instanceof Rel && value.kind === "collection") return value;
    throw new CrudError(this.#code, "_meta.ancestor must be an ECSON collection reference ($rel with collection and id)", { rule: "META_ANCESTOR" });
  }

  /** META_ORIGIN: an ECSON reference. */
  #checkOrigin(value: unknown): Rel {
    if (value instanceof Rel) return value;
    throw new CrudError(this.#code, "_meta.origin must be an ECSON reference ($rel)", { rule: "META_ORIGIN" });
  }
}
