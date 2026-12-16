// D169: operation states as Resources of the `@operations` system Collection (design 6.10, D6), read and written with
// the system storage's primitives, outside any data transaction (no atomicity with data). The stored document is the
// source of truth; what is kept in memory serves only the writes of a running operation (coalescing).
import { CrudError, ID_KEY, type ExecCtx, type OperationName, type OperationResult, type OperationState, type PrimitiveRequest, type PrimitiveResult, type Provider, type Resource, type ResultMeta } from "@crud-api/core";
import type { Codec } from "@ecson/core";
import { and, condition, or } from "@unquery/core";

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
 * REPR_DOWNGRADE loss) and reading it back rebuilds the exact result. `meta` (ECSON text) is the Metadata of a pending
 * state, kept for the failure the Server writes when the operation stalls (ASYNC_STALLED). A pending state's
 * `expiresAt` stays the accept plus the retention: a running state never expires (ASYNC_RETENTION, S97), and
 * `pendingExpiresAt` gives what a lookup reports.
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
  readonly meta?: string;
  readonly output?: string;
}

/**
 * The retention and the stall limit of one Server, in ms (ASYNC_RETENTION, ASYNC_STALLED), with its clock and the
 * failure of a stalled operation (written by `stalledDocument`).
 */
export interface Lifetimes {
  readonly retention: number;
  readonly stallTimeout: number;
  readonly clock: () => number;
}

/** The instant a pending state stalls (ASYNC_STALLED): its last update plus the stall limit. */
export const stallsAt = (doc: OperationDocument, lifetimes: Lifetimes): number => doc.updatedAt + lifetimes.stallTimeout;

/**
 * The `expiresAt` a pending state reports at `now` (ASYNC_RETENTION, S97): the stored one (the accept plus the
 * retention) until it passes, then `now` plus the retention. It is never in the past, never decreases, and never
 * exceeds the final one, which counts from the completion (`completedAt` is at least `now`).
 */
export const pendingExpiresAt = (doc: OperationDocument, now: number, lifetimes: Lifetimes): number =>
  doc.expiresAt > now ? doc.expiresAt : now + lifetimes.retention;

/** The most states one sweep removes (D169, amended by D335): a backlog drains over the next accepts. */
export const SWEEP_BATCH = 100;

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
   * Removes the expired states (design 7.3: "removed by deleteByQuery on the retention limit"): one `find` of at most
   * `SWEEP_BATCH` states with `expiresAt <= now`, then one `remove` by IDs. A pending state never expires
   * (ASYNC_RETENTION, S97): a pending one is removed only when the failure it gets on stalling has expired too
   * (`updatedAt + stallTimeout + retention <= now`, ASYNC_STALLED), and the filter says so, so pending states never
   * fill the batch. One sweep at a time (D335): a call while one runs waits for it instead of starting another. Never
   * throws: a failure leaves the states for the next sweep, and lookups refuse them anyway.
   */
  sweep(now: number, lifetimes: Lifetimes): Promise<void> {
    if (this.#sweeping !== null) return this.#sweeping;
    const run = this.#sweep(now, lifetimes).finally(() => {
      this.#sweeping = null;
    });
    this.#sweeping = run;
    return run;
  }

  #sweeping: Promise<void> | null = null;

  async #sweep(now: number, lifetimes: Lifetimes): Promise<void> {
    try {
      const stalledBefore = now - lifetimes.stallTimeout - lifetimes.retention;
      const found = await this.#run({
        kind: "find",
        collection: OPERATIONS_COLLECTION,
        key: ID_KEY,
        filter: and([condition(["expiresAt"], "lte", now), or([condition(["status"], "ne", "pending"), condition(["updatedAt"], "lte", stalledBefore)])]),
        sort: [],
        projection: null,
        page: { kind: "offset", offset: 0, limit: SWEEP_BATCH },
        count: false,
      });
      const expired = (r: Resource): boolean => r.status !== "pending" || (typeof r.updatedAt === "number" && r.updatedAt <= stalledBefore);
      const ids = found.kind === "find" ? found.resources.filter(expired).map((r) => r._id).filter((id): id is string => typeof id === "string") : [];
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

  /** ECSON text of the Metadata a pending state keeps (ASYNC_STALLED). */
  encodeMeta(meta: ResultMeta): string {
    return this.#codec.stringify(meta);
  }

  /** The Metadata `encodeMeta` was given, or undefined when the text holds no Metadata. */
  decodeMeta(text: string): ResultMeta | undefined {
    const value = this.#codec.parse(text) as Partial<ResultMeta> | null;
    if (typeof value !== "object" || value === null || typeof value.correlationId !== "string" || typeof value.specs !== "object" || value.specs === null) return undefined;
    if (!Array.isArray(value.warnings)) return undefined;
    return value as ResultMeta;
  }

  /**
   * The state of a document (D167): the owner and the Metadata of a pending state stay in storage, the output becomes
   * the result. `expiresAt` replaces the stored one (a pending state reports `pendingExpiresAt`).
   */
  toState(doc: OperationDocument, expiresAt: number = doc.expiresAt): OperationState {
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
    state.expiresAt = expiresAt;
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
  for (const name of ["progress", "completedAt", "owner", "meta", "output"]) if (doc[name] === null) delete doc[name];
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
    (doc.meta === undefined || typeof doc.meta === "string") &&
    (completed ? isTime(doc.completedAt) && typeof doc.output === "string" : doc.completedAt === undefined && doc.output === undefined);
  if (!valid) throw new Error(`the stored state of the operation ${id} does not have the shape of @operations documents`);
  if (progress !== undefined) doc.progress = progress.total === undefined || progress.total === null ? { done: progress.done } : { done: progress.done, total: progress.total };
  return doc as unknown as OperationDocument;
}

/** `setTimeout` waits at most 2^31 - 1 ms; a longer stall limit is waited for in steps. */
const MAX_TIMER = 2_147_483_647;

/** Lets a timer not keep the process alive: `unref` on Node and Bun, `Deno.unrefTimer` on Deno. */
function unref(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && typeof (timer as { unref?: unknown }).unref === "function") {
    (timer as { unref(): void }).unref();
    return;
  }
  const deno = (globalThis as { Deno?: { unrefTimer?: (id: number) => void } }).Deno;
  if (typeof timer === "number" && typeof deno?.unrefTimer === "function") deno.unrefTimer(timer);
}

/**
 * The writes of one running operation (D169): progress is written with `replace`, coalesced (one write in flight, the
 * newest value written after it, the values in between never), and the final state after any pending progress write.
 * A failed progress write is ignored. `onWritten` receives each state once it is stored (watchers). Progress writes
 * change `progress` and `updatedAt` only: a running state never expires (ASYNC_RETENTION, S97).
 *
 * ASYNC_STALLED: the operation stalls at `updatedAt + stallTimeout` by the Server's clock. From then on nothing but its
 * failure is written (`stalled`, built by the extension): `fail()` writes it, called by the timer (`arm`), by a lookup,
 * by a progress report or a completion that come too late; the first final state wins, so a late outcome is discarded.
 */
export class StateWriter {
  readonly #store: OperationStore;
  readonly #lifetimes: Lifetimes;
  readonly #stalled: (doc: OperationDocument) => OperationDocument;
  readonly #onWritten: (state: OperationState) => void;
  #doc: OperationDocument;
  /** The last value reported, which the final state keeps. */
  #progress: Progress | undefined;
  /** The newest value not written yet. */
  #queued: Progress | undefined;
  #inflight: Promise<void> | undefined;
  /** The final state, once a completion or the stall settled it. */
  #final: Promise<OperationState | undefined> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #armed = false;
  #signalEnded!: () => void;
  /** Resolves when the operation is ended as stalled (`fail()`), so the task stops waiting for the run. */
  readonly ended: Promise<void>;

  constructor(store: OperationStore, doc: OperationDocument, lifetimes: Lifetimes, stalled: (doc: OperationDocument) => OperationDocument, onWritten: (state: OperationState) => void) {
    this.#store = store;
    this.#doc = doc;
    this.#lifetimes = lifetimes;
    this.#stalled = stalled;
    this.#onWritten = onWritten;
    this.ended = new Promise((resolve) => {
      this.#signalEnded = resolve;
    });
  }

  /** Whether the operation has stalled at `now` (ASYNC_STALLED), by its last stored update. */
  isStalled(now: number): boolean {
    return stallsAt(this.#doc, this.#lifetimes) <= now;
  }

  /** ASYNC_PROGRESS: the core already dropped values that are not valid (D167). */
  progress(done: number, total?: number): void {
    if (this.#final !== undefined) return;
    this.#progress = total === undefined ? { done } : { done, total };
    this.#queued = this.#progress;
    this.#inflight ??= this.#drain();
  }

  async #drain(): Promise<void> {
    for (let progress = this.#queued; progress !== undefined && this.#final === undefined; progress = this.#queued) {
      this.#queued = undefined;
      const now = this.#lifetimes.clock();
      if (this.isStalled(now)) {
        // Too late: the operation already stalled; it ends as failed (ASYNC_STALLED). Not awaited: `fail` awaits this.
        void this.fail();
        break;
      }
      const doc: OperationDocument = { ...this.#doc, progress, updatedAt: now };
      try {
        await this.#store.replace(doc);
        this.#doc = doc;
      } catch {
        continue; // ignored: progress is informative (ASYNC_PROGRESS is a MAY)
      }
      if (this.#armed) this.#schedule();
      this.#onWritten(this.#store.toState(doc, pendingExpiresAt(doc, now, this.#lifetimes)));
    }
    this.#inflight = undefined;
  }

  /**
   * Watches the stall limit with a timer while the operation runs (ASYNC_STALLED), so that a stuck operation ends, and
   * its callback is sent, even when no Client looks it up. The timer does not keep the process alive (`unref`); each
   * progress write restarts it.
   */
  arm(): void {
    if (this.#final !== undefined) return;
    this.#armed = true;
    this.#schedule();
  }

  disarm(): void {
    this.#armed = false;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    const wait = Math.min(Math.max(stallsAt(this.#doc, this.#lifetimes) - this.#lifetimes.clock(), 0), MAX_TIMER);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (!this.#armed || this.#final !== undefined) return;
      if (this.isStalled(this.#lifetimes.clock())) void this.fail();
      else this.#schedule();
    }, wait);
    unref(this.#timer);
  }

  /**
   * Stores the final state (ASYNC_POLL_SUCCESS, ASYNC_POLL_FAILURE) once any progress write is over, with
   * `expiresAt = completedAt + retention` (ASYNC_RETENTION: the retention counts from the completion). Resolves with
   * the state as read back from the stored text, or undefined when the write failed: the state then stays pending
   * until it stalls. A completion that comes once the operation has stalled is discarded (ASYNC_STALLED): the answer
   * is the failure `fail()` writes.
   */
  complete(result: OperationResult): Promise<OperationState | undefined> {
    if (this.#final !== undefined) return this.#final;
    const final = (async (): Promise<OperationState | undefined> => {
      await this.#inflight;
      const now = this.#lifetimes.clock();
      if (this.isStalled(now)) return this.#writeStalled();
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
      const { meta: _pending, ...kept } = this.#doc;
      const doc: OperationDocument = {
        ...kept,
        status,
        ...(this.#progress !== undefined ? { progress: this.#progress } : {}),
        updatedAt: now,
        completedAt: now,
        expiresAt: now + this.#lifetimes.retention,
        output,
      };
      try {
        await this.#store.replace(doc);
      } catch {
        return undefined;
      }
      return this.#store.toState(doc);
    })();
    this.#final = final;
    this.disarm();
    return final;
  }

  /**
   * Ends the operation as stalled (ASYNC_STALLED): once any progress write is over, writes the failure the extension
   * builds (`INTERNAL`, completed at `updatedAt + stallTimeout`) and resolves with it, also when that write fails, since
   * every lookup reads a stalled state as that failure anyway. Called again, or after a completion, it gives the same
   * final state.
   */
  fail(): Promise<OperationState | undefined> {
    if (this.#final !== undefined) return this.#final;
    const final = (async (): Promise<OperationState | undefined> => {
      await this.#inflight;
      return this.#writeStalled();
    })();
    this.#final = final;
    this.disarm();
    this.#signalEnded();
    return final;
  }

  async #writeStalled(): Promise<OperationState> {
    const doc = this.#stalled(this.#progress === undefined ? this.#doc : { ...this.#doc, progress: this.#progress });
    try {
      await this.#store.replace(doc);
    } catch {
      // ignored: lookups read the stalled pending document as this failure (ASYNC_STALLED)
    }
    return this.#store.toState(doc);
  }
}
