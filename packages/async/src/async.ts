// D168: the Asynchronous operations extension (`specs/async`, design 6.10 and 7.3) as an extension with the core's
// execution hook (D167): which operations may run asynchronously (ASYNC_SERVER_MATRIX), how one is accepted (its state
// stored in `@operations`, its run handed to the runner) and how its state is looked up.
import {
  BASE_SPEC,
  CrudError,
  negotiateSpecs,
  OPERATIONS,
  type ExecutionHook,
  type ExecutionSupport,
  type Extension,
  type ExtensionEnv,
  type OperationLookupMeta,
  type OperationName,
  type OperationState,
  type ResultMeta,
} from "@crud-api/core";
import { inProcessRunner, type AsyncRunner } from "./runner.ts";
import { isOperationId, OperationStore, pendingExpiresAt, stallsAt, StateWriter, type Lifetimes, type OperationDocument } from "./store.ts";

/** The version of the Asynchronous operations specification this package implements. */
export const ASYNC_VERSION = "0.3.0";

export interface AsyncOptions {
  /** The operations that may run asynchronously; default every Base operation and `listByView`. The others are sync only. */
  readonly operations?: readonly OperationName[];
  /**
   * True: those operations run only asynchronously (ASYNC_SERVER_MATRIX, "Server supports async only"). Default false:
   * both modes ("Server supports both").
   */
  readonly only?: boolean;
  /**
   * How long a state is kept after the operation completes, in ms (ASYNC_RETENTION); default one day. A running state
   * never expires.
   */
  readonly retention?: number;
  /**
   * How long an operation may run without an update of its state (the accept or the last progress write), in ms,
   * before the Server ends it as failed with INTERNAL (ASYNC_STALLED); default one day.
   */
  readonly stallTimeout?: number;
  /** The polling interval suggested in every state, in ms; default 1000. */
  readonly pollInterval?: number;
  /** Runs the accepted operations; default `inProcessRunner()` (D170). */
  readonly runner?: AsyncRunner;
  /** New Operation IDs, UUIDv7 in `uuid-hex` (ASYNC_OPERATION_ID); default the Server's UUIDv7 generator. */
  readonly generateId?: () => string;
  /**
   * The owner of a state, from the Client's identity (`meta.principal`); a state with an owner is found only by a
   * lookup whose principal gives the same owner (D169). Undefined: no owner, any Client that knows the ID finds it.
   */
  readonly owner?: (principal: unknown) => string | undefined;
  /**
   * The most operations this process runs asynchronously at the same time, from the accept to the end of the task
   * (ASYNC_RUNNING_LIMIT); default 1000. Past it the operation runs synchronously when it supports both modes and the
   * Client only prefers async; a requirement fails with NEGOTIATION, and an async-only operation with UNSUPPORTED.
   * Zero accepts none.
   */
  readonly maxRunning?: number;
  /**
   * The same limit for each Client (ASYNC_RUNNING_LIMIT); default 100. A Client is its owner (`owner`) or, without
   * `owner`, a string `meta.principal`; a request without one counts only against `maxRunning`.
   */
  readonly maxRunningPerOwner?: number;
}

const DEFAULT_RETENTION = 86_400_000;
const DEFAULT_STALL_TIMEOUT = 86_400_000;
const DEFAULT_POLL_INTERVAL = 1000;
/** ASYNC_RUNNING_LIMIT (D332): the operations running at the same time, in total and per Client. */
export const DEFAULT_MAX_RUNNING = 1000;
export const DEFAULT_MAX_RUNNING_PER_OWNER = 100;
/** Every operation the execution hook can be asked about: the Base ones and `listByView` (D155). */
const KNOWN_OPERATIONS: readonly OperationName[] = Object.freeze([...OPERATIONS, "listByView"]);

/**
 * The largest `retention` and `pollInterval`, ten years in ms (D168): `expiresAt = now + retention` must stay a safe
 * integer and a date every Protocol can write (HTTP `Expires`, ISO 8601), which a value near `MAX_SAFE_INTEGER` breaks.
 */
const MAX_DURATION = 315_360_000_000;

const isDuration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_DURATION;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

interface Config {
  readonly operations: ReadonlySet<OperationName>;
  readonly only: boolean;
  readonly retention: number;
  readonly stallTimeout: number;
  readonly pollInterval: number;
  readonly runner: AsyncRunner;
  readonly generateId: (() => string) | undefined;
  readonly owner: ((principal: unknown) => string | undefined) | undefined;
  readonly maxRunning: number;
  readonly maxRunningPerOwner: number;
}

/** D168: options are checked at construction; a bad one is a `TypeError`. */
function configure(options: AsyncOptions | undefined): Config {
  if (options === undefined) options = {};
  if (typeof options !== "object" || options === null) throw new TypeError("asyncOperations: the options must be an object");
  const {
    operations = KNOWN_OPERATIONS,
    only = false,
    retention = DEFAULT_RETENTION,
    stallTimeout = DEFAULT_STALL_TIMEOUT,
    pollInterval = DEFAULT_POLL_INTERVAL,
    runner,
    generateId,
    owner,
    maxRunning = DEFAULT_MAX_RUNNING,
    maxRunningPerOwner = DEFAULT_MAX_RUNNING_PER_OWNER,
  } = options;
  if (!Array.isArray(operations) || !operations.every((operation) => KNOWN_OPERATIONS.includes(operation))) {
    throw new TypeError(`asyncOperations: operations must be a list of ${KNOWN_OPERATIONS.join(", ")}`);
  }
  if (typeof only !== "boolean") throw new TypeError("asyncOperations: only must be a boolean");
  if (!isDuration(retention)) throw new TypeError(`asyncOperations: retention must be a positive integer (ms) up to ${MAX_DURATION}`);
  if (!isDuration(stallTimeout)) throw new TypeError(`asyncOperations: stallTimeout must be a positive integer (ms) up to ${MAX_DURATION}`);
  if (!isDuration(pollInterval)) throw new TypeError(`asyncOperations: pollInterval must be a positive integer (ms) up to ${MAX_DURATION}`);
  if (runner !== undefined && (typeof runner !== "object" || runner === null || typeof runner.run !== "function")) {
    throw new TypeError("asyncOperations: runner must have a run function");
  }
  if (generateId !== undefined && typeof generateId !== "function") throw new TypeError("asyncOperations: generateId must be a function");
  if (owner !== undefined && typeof owner !== "function") throw new TypeError("asyncOperations: owner must be a function");
  if (!isCount(maxRunning)) throw new TypeError("asyncOperations: maxRunning must be a non-negative integer");
  if (!isCount(maxRunningPerOwner)) throw new TypeError("asyncOperations: maxRunningPerOwner must be a non-negative integer");
  return { operations: new Set(operations), only, retention, stallTimeout, pollInterval, runner: runner ?? inProcessRunner(), generateId, owner, maxRunning, maxRunningPerOwner };
}

/**
 * What `attach` gives the hook: the store over the system storage, the clock, the UUIDv7 generator, the lifetimes of
 * the states and the specifications the Server implements (`BASE_SPEC` and the enabled extensions'), for the rebuilt
 * Metadata of `rebuiltMeta`.
 */
interface Attached {
  readonly store: OperationStore;
  readonly clock: () => number;
  readonly newUuid: () => string;
  readonly lifetimes: Lifetimes;
  readonly specs: Readonly<Record<string, readonly string[]>>;
}

/**
 * The Metadata of a pending document that kept none (a seeded state), for the failure written when it stalls
 * (ASYNC_STALLED). An accepted operation keeps the exact Metadata the core gives the hook (D186); this one is REBUILT:
 * `specs` from `BASE_SPEC` and the enabled extensions (wrong for a Server created with its own `specs`), the ECSON
 * representation, the Operation ID as Correlation ID and no Warnings.
 */
function rebuiltMeta(specs: Readonly<Record<string, readonly string[]>>, id: string): ResultMeta {
  return { representation: "ecson", specs: negotiateSpecs(specs), correlationId: id, warnings: [] };
}

/** The Metadata a pending document keeps (the accepted Metadata, D186), rebuilt when missing or malformed (a seeded state). */
function storedMeta(store: OperationStore, specs: Readonly<Record<string, readonly string[]>>, doc: OperationDocument): ResultMeta {
  if (doc.meta !== undefined) {
    try {
      const meta = store.decodeMeta(doc.meta);
      if (meta !== undefined) return meta;
    } catch {
      // rebuilt below
    }
  }
  return rebuiltMeta(specs, doc._id);
}

/**
 * ASYNC_STALLED: the failed document of a pending state that stalled, completed at `updatedAt + stallTimeout` (the same
 * instant whoever writes it: the running task, a lookup, any process) and kept for the retention from then
 * (ASYNC_RETENTION). Its result is INTERNAL, rule ASYNC_STALLED, with the Metadata the pending state kept; a write
 * reports no Modified Count, since what it changed is unknown.
 */
function stalledDocument(attached: Attached, doc: OperationDocument): OperationDocument {
  const { store, lifetimes, specs } = attached;
  const completedAt = stallsAt(doc, lifetimes);
  const error = new CrudError("INTERNAL", `the operation had no update for ${lifetimes.stallTimeout} ms and was ended by the Server`, { rule: "ASYNC_STALLED" });
  const output = store.encode({ ok: false, error, meta: storedMeta(store, specs, doc) });
  const { meta: _pending, ...kept } = doc;
  return { ...kept, status: "failed", updatedAt: completedAt, completedAt, expiresAt: completedAt + lifetimes.retention, output };
}

/** The lookup failure of D169: unknown, malformed, foreign and expired IDs fail alike (NOT_FOUND, target `operation`). */
function notFound(id: string, rule: "ASYNC_PROTOCOL_LOOKUP" | "ASYNC_RETENTION"): CrudError {
  return new CrudError("NOT_FOUND", `operation ${id} not found`, { target: "operation", rule });
}

/**
 * The Asynchronous operations extension (D168). Needs the system storage (design 6.10, D6), where each state is a
 * Resource of `@operations` (D169); one instance per Server (a second `attach` throws).
 */
export function asyncOperations(options?: AsyncOptions): Extension {
  const config = configure(options);
  let attached: Attached | undefined;
  /** In-process listeners by Operation ID (D172); dropped once the operation completes. */
  const watchers = new Map<string, Set<(state: OperationState) => void>>();
  /** The writers of the operations running in this process, by Operation ID, so a lookup ends a stalled one. */
  const running = new Map<string, StateWriter>();
  /** ASYNC_RUNNING_LIMIT: the operations accepted here whose task has not ended, in total and by Client. */
  let inFlight = 0;
  const inFlightOf = new Map<string, number>();

  const env = (): Attached => {
    if (attached === undefined) throw new Error("the async extension is not attached to a Server; pass it to createCrudServer");
    return attached;
  };
  const notify = (state: OperationState): void => {
    for (const listener of [...(watchers.get(state.id) ?? [])]) {
      try {
        listener(state);
      } catch {
        // ignored: one listener never harms the operation or the other listeners
      }
    }
  };
  /** The owner of a state for the Client's identity (D169); a non-string value is no owner. */
  const ownerOf = (principal: unknown): string | undefined => {
    const owner = config.owner?.(principal);
    return typeof owner === "string" ? owner : undefined;
  };
  /** The Client counted against `maxRunningPerOwner`: its owner, or a string principal when there is no `owner`. */
  const clientOf = (principal: unknown): string | undefined =>
    config.owner !== undefined ? ownerOf(principal) : typeof principal === "string" ? principal : undefined;
  const release = (client: string | undefined): void => {
    inFlight--;
    if (client === undefined) return;
    const count = (inFlightOf.get(client) ?? 1) - 1;
    if (count > 0) inFlightOf.set(client, count);
    else inFlightOf.delete(client);
  };

  const hook: ExecutionHook = {
    // ASYNC_SERVER_MATRIX: the listed operations support "both" (or "async" with `only`), the others "sync".
    support(operation: OperationName): ExecutionSupport {
      if (!config.operations.has(operation)) return "sync";
      return config.only ? "async" : "both";
    },

    async accept(input) {
      const attached = env();
      const meta = input.request.meta;
      // ASYNC_RUNNING_LIMIT: the slot is taken before the first await, so concurrent accepts never pass the limit
      // together; it is given back when the task ends, or here when the operation is not handed to the runner.
      const client = clientOf(meta?.principal);
      if (inFlight >= config.maxRunning || (client !== undefined && (inFlightOf.get(client) ?? 0) >= config.maxRunningPerOwner)) {
        const data = inFlight >= config.maxRunning ? { maxRunning: config.maxRunning } : { maxRunningPerOwner: config.maxRunningPerOwner };
        return { declined: new CrudError("UNSUPPORTED", "the Server is running too many asynchronous operations", { rule: "ASYNC_RUNNING_LIMIT", data }) };
      }
      inFlight++;
      if (client !== undefined) inFlightOf.set(client, (inFlightOf.get(client) ?? 0) + 1);
      let handed = false;
      try {
        const { store, clock, newUuid, lifetimes } = attached;
        const now = clock();
        await store.sweep(now, lifetimes); // D169: expired states go first; never fails the accept
        const id = config.generateId === undefined ? newUuid() : config.generateId();
        // ASYNC_OPERATION_ID; the core turns the throw into INTERNAL (D19).
        if (!isOperationId(id)) throw new Error("generateId did not return a UUIDv7 in uuid-hex");
        const owner = config.owner === undefined ? undefined : ownerOf(meta?.principal);
        const doc: OperationDocument = {
          _id: id,
          status: "pending",
          operation: input.operation,
          collection: input.collection,
          createdAt: now,
          updatedAt: now,
          // ASYNC_RETENTION: reported until it passes, then moved forward while the operation runs (`pendingExpiresAt`).
          expiresAt: now + config.retention,
          pollInterval: config.pollInterval,
          ...(owner !== undefined ? { owner } : {}),
          ...(meta?.asyncContext !== undefined ? { context: meta.asyncContext } : {}),
          meta: store.encodeMeta(input.meta), // ASYNC_STALLED: the accepted Metadata, Warnings included (D186)
        };
        // ASYNC_POLL_PENDING: the state is stored before the accept resolves, so it is retrievable at once.
        await store.insert(doc);
        // D170 (amended by the final review, D7): run the closure, store the final state, notify the watchers and drop
        // them, then `onSettled` (its failure ignored), so a slow callback delivery never delays an SSE `done`.
        // ASYNC_STALLED: the run races the stall limit; an operation that stalled before its task started never runs,
        // and one that stalls while running ends as failed, its later outcome discarded. Either way `onSettled` gets the
        // failure, so the callback is sent.
        const task = async (): Promise<void> => {
          const writer = new StateWriter(store, doc, lifetimes, (pending) => stalledDocument(attached, pending), notify);
          running.set(id, writer);
          try {
            let final: OperationState | undefined;
            if (writer.isStalled(clock())) {
              final = await writer.fail();
            } else {
              writer.arm();
              const outcome = await Promise.race([input.run((done, total) => writer.progress(done, total)).then((result) => ({ result })), writer.ended.then(() => undefined)]);
              final = outcome === undefined ? await writer.fail() : await writer.complete(outcome.result);
            }
            running.delete(id);
            // Not stored: the final write failed; the state stays pending until it stalls (ASYNC_STALLED).
            if (final === undefined) return;
            notify(final);
            watchers.delete(id);
            try {
              await meta?.onSettled?.(final);
            } catch {
              // ignored (D170): a callback failure never changes the stored state
            }
          } finally {
            writer.disarm();
            if (running.get(id) === writer) running.delete(id);
            watchers.delete(id);
            release(client);
          }
        };
        const waitUntil = meta?.waitUntil;
        config.runner.run(task, typeof waitUntil === "function" ? { waitUntil } : {});
        handed = true;
        return store.toState(doc, pendingExpiresAt(doc, now, lifetimes));
      } finally {
        if (!handed) release(client);
      }
    },

    async get(id: string, meta: OperationLookupMeta): Promise<OperationState> {
      const attached = env();
      const { store, clock, lifetimes } = attached;
      if (!isOperationId(id)) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      const doc = await store.read(id);
      if (doc === null) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      // D169: a foreign state is as unknown as a missing one.
      if (doc.owner !== undefined && doc.owner !== ownerOf(meta.principal)) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      const now = clock();
      if (doc.status === "pending") {
        // ASYNC_RETENTION: a running state never expires. ASYNC_STALLED: a stalled one is its failure, which the
        // writer running it in this process writes (so its callback goes out), else this lookup.
        const writer = running.get(id);
        let state: OperationState | undefined;
        if (writer !== undefined) {
          // The writer knows the last update even when this read raced a progress write.
          if (!writer.isStalled(now)) return store.toState(doc, pendingExpiresAt(doc, now, lifetimes));
          state = await writer.fail(); // undefined: a completion won the race and its final write failed
        }
        if (state === undefined) {
          if (stallsAt(doc, lifetimes) > now) return store.toState(doc, pendingExpiresAt(doc, now, lifetimes));
          const failed = stalledDocument(attached, doc);
          if (failed.expiresAt > now) {
            try {
              await store.replace(failed);
            } catch {
              // ignored: the next lookup reads the stalled state the same way
            }
          }
          state = store.toState(failed);
        }
        if (state.expiresAt !== undefined && state.expiresAt <= now) throw notFound(id, "ASYNC_RETENTION");
        return state;
      }
      // ASYNC_RETENTION: at `expiresAt` the state is gone, whether or not the sweep removed it yet.
      if (doc.expiresAt <= now) throw notFound(id, "ASYNC_RETENTION");
      return store.toState(doc);
    },

    // D172: any ID may be watched; an unknown one never fires. Listeners are dropped once the operation completes.
    watch(id: string, listener: (state: OperationState) => void): () => void {
      let listeners = watchers.get(id);
      if (listeners === undefined) {
        listeners = new Set();
        watchers.set(id, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = watchers.get(id);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) watchers.delete(id);
      };
    },
  };

  return Object.freeze({
    name: "async",
    spec: "async",
    versions: Object.freeze([ASYNC_VERSION]),
    needsSystemStorage: true,
    attach(e: ExtensionEnv): void {
      if (attached !== undefined) throw new Error("the async extension is already attached to a Server: create one instance per Server");
      // D6: the core refuses to start without system storage; this guards a direct call.
      if (e.system === null) throw new Error("the async extension needs system storage (design 6.10)");
      const specs: Record<string, readonly string[]> = { ...BASE_SPEC };
      for (const name of e.extensions) {
        const extension = e.extension(name);
        if (extension !== undefined) specs[extension.spec] = extension.versions;
      }
      attached = {
        store: new OperationStore(e.system, e.codec),
        clock: e.clock,
        newUuid: () => e.newUuid(),
        lifetimes: { retention: config.retention, stallTimeout: config.stallTimeout, clock: e.clock },
        specs,
      };
    },
    execution: Object.freeze(hook),
  });
}
