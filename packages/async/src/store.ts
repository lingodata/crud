// D169: operation states as Resources of the `@operations` system Collection (design 6.10, D6), read and written with
// the system storage's primitives, outside any data transaction (no atomicity with data). The stored document is the
// source of truth; what is kept in memory serves only the writes of a running operation (coalescing).
import { CrudError, ID_KEY, type ExecCtx, type OperationName, type OperationResult, type OperationState, type PrimitiveRequest, type PrimitiveResult, type Provider, type Resource, type ResultMeta } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { condition } from "@unquery/core";

/** The system Collection of the operation states (design 6.10): never a CRUD Collection, reached through lookups only. */
export const OPERATIONS_COLLECTION = "@operations";

/** ASYNC_OPERATION_ID: a UUIDv7 (version 7, variant 10) in `uuid-hex`, lowercase. */
const UUID_V7_HEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether `id` is an Operation ID: a UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID). */
export function isOperationId(id: unknown): id is string {
  return typeof id === "string" && UUID_V7_HEX.test(id);
}

export type Progress = { readonly done: number; readonly total?: number };

/**
 * The stored shape of a state (D169), documented in the README. Dates are Unix ms numbers so that every provider can
 * compare them (the sweep); `output` is ECSON text, so any provider stores it whatever its native types (no
 * REPR_DOWNGRADE loss) and reading it back rebuilds the exact result.
 */
export interface OperationDocument {
  readonly _id: string;
  readonly status: OperationState["status"];
  readonly operation: OperationName;
  readonly collection: string;
  readonly progress?: Progress;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly expiresAt: number;
  readonly pollInterval: number;
  readonly owner?: string;
  readonly context?: unknown;
  readonly output?: string;
}

const STATUSES: ReadonlySet<unknown> = new Set(["pending", "succeeded", "failed"]);
const isTime = (value: unknown): value is number => Number.isSafeInteger(value);

/** The states of one Server in its system storage (D169). */
export class OperationStore {
  readonly #system: Provider;
  readonly #codec: Codec;

  constructor(system: Provider, codec: Codec) {
    this.#system = system;
    this.#codec = codec;
  }

  /** One primitive on the system storage with a silent context (no Warning of its own reaches a Client). */
  async #run(request: PrimitiveRequest): Promise<PrimitiveResult> {
    const ctx: ExecCtx = { warn: () => {}, codec: this.#codec };
    return this.#system.execute(this.#system.prepare(request, ctx), ctx);
  }

  async insert(doc: OperationDocument): Promise<void> {
    await this.#run({ kind: "insert", collection: OPERATIONS_COLLECTION, key: ID_KEY, resources: [doc as unknown as Resource] });
  }

  async replace(doc: OperationDocument): Promise<void> {
    await this.#run({ kind: "replace", collection: OPERATIONS_COLLECTION, key: ID_KEY, id: doc._id, resource: doc as unknown as Resource });
  }

  /** Removes the state `id`, if still stored; never throws (the sweep or a later call removes it otherwise). */
  async remove(id: string): Promise<void> {
    try {
      await this.#run({ kind: "remove", collection: OPERATIONS_COLLECTION, key: ID_KEY, ids: [id] });
    } catch {
      // ignored: lookups refuse an expired state anyway (ASYNC_RETENTION)
    }
  }

  /** The stored document, or null when there is none. A malformed document throws (INTERNAL for the Client, D19). */
  async read(id: string): Promise<OperationDocument | null> {
    let result: PrimitiveResult;
    try {
      result = await this.#run({ kind: "findByIds", collection: OPERATIONS_COLLECTION, key: ID_KEY, ids: [id], projection: null });
    } catch (error) {
      // A system storage that has no `@operations` yet (nothing accepted so far) holds no state.
      if (error instanceof CrudError && error.code === "NOT_FOUND") return null;
      throw error;
    }
    const found = result.kind === "findByIds" ? result.resources.find((r) => r !== null && r !== undefined && r._id === id) : undefined;
    if (found === undefined) return null;
    return checkDocument(found, id);
  }

  /**
   * Removes the states with `expiresAt <= now` (design 7.3: "removed by deleteByQuery on the retention limit"): one
   * `find` with that UnQuery filter, then one `remove` by IDs. Never throws: a failure leaves the states for the next
   * sweep, and lookups refuse them anyway (ASYNC_RETENTION).
   */
  async sweep(now: number): Promise<void> {
    try {
      const found = await this.#run({
        kind: "find",
        collection: OPERATIONS_COLLECTION,
        key: ID_KEY,
        filter: condition(["expiresAt"], "lte", now),
        sort: [],
        projection: null,
        page: { kind: "offset", offset: 0, limit: null },
        count: false,
      });
      const ids = found.kind === "find" ? found.resources.map((r) => r._id).filter((id): id is string => typeof id === "string") : [];
      if (ids.length > 0) await this.#run({ kind: "remove", collection: OPERATIONS_COLLECTION, key: ID_KEY, ids });
    } catch {
      // reported to nothing (D169): the accept goes on
    }
  }

  /**
   * The ECSON text of a result (D169): `{ resources, meta }` on success, `{ error: { code, message, rule?, target?,
   * data }, meta }` on failure. The `cause` of an INTERNAL error is never kept (D19).
   */
  encode(result: OperationResult): string {
    if (result.ok) return this.#codec.stringify({ resources: result.resources, meta: result.meta });
    const { code, message, rule, target, data } = result.error;
    const error: Record<string, unknown> = { code, message };
    if (rule !== undefined) error.rule = rule;
    if (target !== undefined) error.target = target;
    error.data = data;
    return this.#codec.stringify({ error, meta: result.meta });
  }

  /** The exact result `encode` was given back, a failure as a CrudError with the same members (D169). */
  decode(text: string): OperationResult {
    const value = this.#codec.parse(text) as { resources?: unknown; error?: Record<string, unknown>; meta: ResultMeta };
    if (value.error === undefined) return { ok: true, resources: value.resources as Resource[] | Resource | null, meta: value.meta };
    const { code, message, rule, target, data } = value.error;
    const options: { rule?: string; target?: string; data?: Record<string, unknown> } = { data: data as Record<string, unknown> };
    if (typeof rule === "string") options.rule = rule;
    if (typeof target === "string") options.target = target;
    return { ok: false, error: new CrudError(code as string, message as string, options), meta: value.meta };
  }

  /** The state of a document (D167): the owner stays in storage, the output becomes the result. */
  toState(doc: OperationDocument): OperationState {
    const state: { -readonly [K in keyof OperationState]: OperationState[K] } = {
      id: doc._id,
      status: doc.status,
      operation: doc.operation,
      collection: doc.collection,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
    if (doc.progress !== undefined) state.progress = doc.progress;
    if (doc.completedAt !== undefined) state.completedAt = doc.completedAt;
    state.expiresAt = doc.expiresAt;
    state.pollInterval = doc.pollInterval;
    if (doc.output !== undefined) state.result = this.decode(doc.output);
    if (doc.context !== undefined) state.context = doc.context;
    return state;
  }
}

/**
 * Checks a stored document against the shape of D169; throws an `Error` (INTERNAL) when it does not match. A `null`
 * optional member reads as absent, for a provider that keeps absent members as nulls (columns).
 */
function checkDocument(stored: Resource, id: string): OperationDocument {
  const doc: Record<string, unknown> = { ...stored };
  for (const name of ["progress", "completedAt", "owner", "output"]) if (doc[name] === null) delete doc[name];
  const progress = doc.progress as Partial<Progress> | undefined;
  const progressOk = progress === undefined || (typeof progress === "object" && isTime(progress.done) && (progress.total === undefined || progress.total === null || isTime(progress.total)));
  const completed = doc.status !== "pending";
  const valid =
    doc._id === id &&
    STATUSES.has(doc.status) &&
    typeof doc.operation === "string" &&
    typeof doc.collection === "string" &&
    progressOk &&
    isTime(doc.createdAt) &&
    isTime(doc.updatedAt) &&
    isTime(doc.expiresAt) &&
    isTime(doc.pollInterval) &&
    (doc.owner === undefined || typeof doc.owner === "string") &&
    (completed ? isTime(doc.completedAt) && typeof doc.output === "string" : doc.completedAt === undefined && doc.output === undefined);
  if (!valid) throw new Error(`the stored state of the operation ${id} does not have the shape of @operations documents`);
  if (progress !== undefined) doc.progress = progress.total === undefined || progress.total === null ? { done: progress.done } : { done: progress.done, total: progress.total };
  return doc as unknown as OperationDocument;
}

/**
 * The writes of one running operation (D169): progress is written with `replace`, coalesced (one write in flight, the
 * newest value written after it, the values in between never), and the final state after any pending progress write.
 * A failed progress write is ignored. `onWritten` receives each state once it is stored (watchers). Each progress write
 * extends `expiresAt` to `updatedAt + retention` (ASYNC_RETENTION: "the Server MAY extend it while the operation
 * runs"); once `expiresAt` has passed nothing is written any more, so an expired state never comes back (S97).
 */
export class StateWriter {
  readonly #store: OperationStore;
  readonly #clock: () => number;
  readonly #onWritten: (state: OperationState) => void;
  readonly #retention: number;
  #doc: OperationDocument;
  /** The last value reported, which the final state keeps. */
  #progress: Progress | undefined;
  /** The newest value not written yet. */
  #queued: Progress | undefined;
  #inflight: Promise<void> | undefined;
  #closed = false;

  constructor(store: OperationStore, doc: OperationDocument, clock: () => number, retention: number, onWritten: (state: OperationState) => void) {
    this.#store = store;
    this.#doc = doc;
    this.#clock = clock;
    this.#retention = retention;
    this.#onWritten = onWritten;
  }

  /** ASYNC_PROGRESS: the core already dropped values that are not valid (D167). */
  progress(done: number, total?: number): void {
    if (this.#closed) return;
    this.#progress = total === undefined ? { done } : { done, total };
    this.#queued = this.#progress;
    this.#inflight ??= this.#drain();
  }

  async #drain(): Promise<void> {
    for (let progress = this.#queued; progress !== undefined; progress = this.#queued) {
      this.#queued = undefined;
      const now = this.#clock();
      if (this.#doc.expiresAt <= now) break; // ASYNC_RETENTION: expired, never revived (S97)
      const doc: OperationDocument = { ...this.#doc, progress, updatedAt: now, expiresAt: now + this.#retention };
      try {
        await this.#store.replace(doc);
        this.#doc = doc;
      } catch {
        continue; // ignored: progress is informative (ASYNC_PROGRESS is a MAY)
      }
      this.#onWritten(this.#store.toState(doc));
    }
    this.#inflight = undefined;
  }

  /**
   * Stores the final state (ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE) once any progress write is over, with `expiresAt`
   * extended to `completedAt + retention` (ASYNC_RETENTION allows it). Resolves with the state as read back from the
   * stored text, or undefined when the write failed: the state then stays pending until it expires. When `expiresAt`
   * has already passed, the final state is not stored and the expired document is removed: the state stays NOT_FOUND
   * (ASYNC_RETENTION: "after that instant, retrieving the state MUST fail"), and undefined is the answer (S97).
   */
  async complete(result: OperationResult): Promise<OperationState | undefined> {
    this.#closed = true;
    await this.#inflight;
    const now = this.#clock();
    if (this.#doc.expiresAt <= now) {
      await this.#store.remove(this.#doc._id);
      return undefined;
    }
    let output: string;
    let status: OperationState["status"] = result.ok ? "succeeded" : "failed";
    try {
      output = this.#store.encode(result);
    } catch {
      status = "failed";
      // A value the Server's codec cannot write: the Client gets INTERNAL rather than a state pending forever (D19).
      const meta: ResultMeta = { representation: result.meta.representation, specs: result.meta.specs, correlationId: result.meta.correlationId, warnings: [] };
      output = this.#store.encode({ ok: false, error: new CrudError("INTERNAL", "the Server could not store the result of the operation"), meta });
    }
    const doc: OperationDocument = {
      ...this.#doc,
      status,
      ...(this.#progress !== undefined ? { progress: this.#progress } : {}),
      updatedAt: now,
      completedAt: now,
      expiresAt: now + this.#retention,
      output,
    };
    try {
      await this.#store.replace(doc);
    } catch {
      return undefined;
    }
    return this.#store.toState(doc);
  }
}
