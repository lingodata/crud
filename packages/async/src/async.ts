// D168: the Asynchronous operations extension (`specs/async`, design 6.10 and 7.3) as an extension with the core's
// execution hook (D167): which operations may run asynchronously (ASYNC_SERVER_MATRIX), how one is accepted (its state
// stored in `@operations`, its run handed to the runner) and how its state is looked up.
import { CrudError, OPERATIONS, type ExecutionHook, type ExecutionSupport, type Extension, type ExtensionEnv, type OperationLookupMeta, type OperationName, type OperationState } from "@crud-api/core";
import { inProcessRunner, type AsyncRunner } from "./runner.ts";
import { isOperationId, OperationStore, StateWriter, type OperationDocument } from "./store.ts";

/** The version of the Asynchronous operations specification this package implements. */
export const ASYNC_VERSION = "0.1.0";

export interface AsyncOptions {
  /** The operations that may run asynchronously; default every Base operation and `listByView`. The others are sync only. */
  readonly operations?: readonly OperationName[];
  /**
   * True: those operations run only asynchronously (ASYNC_SERVER_MATRIX, "Server supports async only"). Default false:
   * both modes ("Server supports both").
   */
  readonly only?: boolean;
  /** How long a state is kept, in ms, after the accept and again after the completion (ASYNC_RETENTION); default one day. */
  readonly retention?: number;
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
}

const DEFAULT_RETENTION = 86_400_000;
const DEFAULT_POLL_INTERVAL = 1000;
/** Every operation the execution hook can be asked about: the Base ones and `listByView` (D155). */
const KNOWN_OPERATIONS: readonly OperationName[] = Object.freeze([...OPERATIONS, "listByView"]);

/**
 * The largest `retention` and `pollInterval`, ten years in ms (D168): `expiresAt = now + retention` must stay a safe
 * integer and a date every Protocol can write (HTTP `Expires`, ISO 8601), which a value near `MAX_SAFE_INTEGER` breaks.
 */
const MAX_DURATION = 315_360_000_000;

const isDuration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_DURATION;

interface Config {
  readonly operations: ReadonlySet<OperationName>;
  readonly only: boolean;
  readonly retention: number;
  readonly pollInterval: number;
  readonly runner: AsyncRunner;
  readonly generateId: (() => string) | undefined;
  readonly owner: ((principal: unknown) => string | undefined) | undefined;
}

/** D168: options are checked at construction; a bad one is a `TypeError`. */
function configure(options: AsyncOptions | undefined): Config {
  if (options === undefined) options = {};
  if (typeof options !== "object" || options === null) throw new TypeError("asyncOperations: the options must be an object");
  const { operations = KNOWN_OPERATIONS, only = false, retention = DEFAULT_RETENTION, pollInterval = DEFAULT_POLL_INTERVAL, runner, generateId, owner } = options;
  if (!Array.isArray(operations) || !operations.every((operation) => KNOWN_OPERATIONS.includes(operation))) {
    throw new TypeError(`asyncOperations: operations must be a list of ${KNOWN_OPERATIONS.join(", ")}`);
  }
  if (typeof only !== "boolean") throw new TypeError("asyncOperations: only must be a boolean");
  if (!isDuration(retention)) throw new TypeError(`asyncOperations: retention must be a positive integer (ms) up to ${MAX_DURATION}`);
  if (!isDuration(pollInterval)) throw new TypeError(`asyncOperations: pollInterval must be a positive integer (ms) up to ${MAX_DURATION}`);
  if (runner !== undefined && (typeof runner !== "object" || runner === null || typeof runner.run !== "function")) {
    throw new TypeError("asyncOperations: runner must have a run function");
  }
  if (generateId !== undefined && typeof generateId !== "function") throw new TypeError("asyncOperations: generateId must be a function");
  if (owner !== undefined && typeof owner !== "function") throw new TypeError("asyncOperations: owner must be a function");
  return { operations: new Set(operations), only, retention, pollInterval, runner: runner ?? inProcessRunner(), generateId, owner };
}

/** What `attach` gives the hook: the store over the system storage, the clock and the UUIDv7 generator. */
interface Attached {
  readonly store: OperationStore;
  readonly clock: () => number;
  readonly newUuid: () => string;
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

  const hook: ExecutionHook = {
    // ASYNC_SERVER_MATRIX: the listed operations support "both" (or "async" with `only`), the others "sync".
    support(operation: OperationName): ExecutionSupport {
      if (!config.operations.has(operation)) return "sync";
      return config.only ? "async" : "both";
    },

    async accept(input) {
      const { store, clock, newUuid } = env();
      const now = clock();
      await store.sweep(now); // D169: expired states go first; never fails the accept
      const id = config.generateId === undefined ? newUuid() : config.generateId();
      // ASYNC_OPERATION_ID; the core turns the throw into INTERNAL (D19).
      if (!isOperationId(id)) throw new Error("generateId did not return a UUIDv7 in uuid-hex");
      const meta = input.request.meta;
      const owner = config.owner === undefined ? undefined : ownerOf(meta?.principal);
      const doc: OperationDocument = {
        _id: id,
        status: "pending",
        operation: input.operation,
        collection: input.collection,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + config.retention, // ASYNC_RETENTION
        pollInterval: config.pollInterval,
        ...(owner !== undefined ? { owner } : {}),
        ...(meta?.asyncContext !== undefined ? { context: meta.asyncContext } : {}),
      };
      // ASYNC_POLL_PENDING: the state is stored before the accept resolves, so it is retrievable at once.
      await store.insert(doc);
      // D170 (amended by the final review, D7): run the closure, store the final state, notify the watchers and drop
      // them, then `onSettled` (its failure ignored), so a slow callback delivery never delays an SSE `done`.
      const task = async (): Promise<void> => {
        try {
          const writer = new StateWriter(store, doc, clock, config.retention, notify);
          const result = await input.run((done, total) => writer.progress(done, total));
          const final = await writer.complete(result);
          // Not stored: the write failed (the state stays pending until it expires, D169), or the operation outlived
          // its retention (the state stays NOT_FOUND, so no callback carries it and watchers get nothing more, S97).
          if (final === undefined) return;
          notify(final);
          watchers.delete(id);
          try {
            await meta?.onSettled?.(final);
          } catch {
            // ignored (D170): a callback failure never changes the stored state
          }
        } finally {
          watchers.delete(id);
        }
      };
      const waitUntil = meta?.waitUntil;
      config.runner.run(task, typeof waitUntil === "function" ? { waitUntil } : {});
      return store.toState(doc);
    },

    async get(id: string, meta: OperationLookupMeta): Promise<OperationState> {
      const { store, clock } = env();
      if (!isOperationId(id)) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      const doc = await store.read(id);
      if (doc === null) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      // D169: a foreign state is as unknown as a missing one.
      if (doc.owner !== undefined && doc.owner !== ownerOf(meta.principal)) throw notFound(id, "ASYNC_PROTOCOL_LOOKUP");
      // ASYNC_RETENTION: at `expiresAt` the state is gone, whether or not the sweep removed it yet.
      if (doc.expiresAt <= clock()) throw notFound(id, "ASYNC_RETENTION");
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
      attached = { store: new OperationStore(e.system, e.codec), clock: e.clock, newUuid: () => e.newUuid() };
    },
    execution: Object.freeze(hook),
  });
}
