// D170: the runner of design 7.3, which runs the task of an operation accepted asynchronously. The task never rejects
// (failures are results, stored in the final state), so a runner only has to start it and keep it alive.

/** Runs the task of an accepted operation (design 7.3, D170). */
export interface AsyncRunner {
  /**
   * Starts or schedules `task`; never awaited by the response. `waitUntil` is the host's (`OperationRequest.meta.waitUntil`),
   * which keeps the process alive until the promise settles (serverless hosts).
   */
  run(task: () => Promise<void>, options: { readonly waitUntil?: (promise: Promise<unknown>) => void }): void;
}

/**
 * The default runner (D170): starts the task at once (on the next microtask) as a promise the response never awaits,
 * hands that promise to `waitUntil` when given, and swallows a rejection after reporting nothing. A pending state whose
 * process stopped stays pending until it expires (D169): nothing is durable but the stored state.
 */
export function inProcessRunner(): AsyncRunner {
  return Object.freeze({
    run(task: () => Promise<void>, options: { readonly waitUntil?: (promise: Promise<unknown>) => void }): void {
      const promise = Promise.resolve()
        .then(task)
        .catch(() => {
          // swallowed: the task stores its own failures as results (D170)
        });
      try {
        options.waitUntil?.(promise);
      } catch {
        // ignored: the host's failure must not reach the accepted response
      }
    },
  });
}

/**
 * A runner for deterministic tests and conformance vectors (D170): tasks queue and run, in order, only on `settle()`,
 * which also runs the tasks queued while settling and never rejects. `size` is the number of tasks queued and not
 * started yet. `waitUntil` is not called: nothing runs until the test settles.
 */
export function manualRunner(): AsyncRunner & { readonly size: number; settle(): Promise<void> } {
  const queue: (() => Promise<void>)[] = [];
  let settling: Promise<void> | undefined;
  const drain = async (): Promise<void> => {
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) {
      try {
        await task();
      } catch {
        // swallowed, as `inProcessRunner` does
      }
    }
  };
  return Object.freeze({
    get size(): number {
      return queue.length;
    },
    run(task: () => Promise<void>): void {
      queue.push(task);
    },
    settle(): Promise<void> {
      // Two calls at once share one drain, so each task runs once and in order; `finally` always runs after this
      // assignment, so a later call drains again.
      settling ??= drain().finally(() => {
        settling = undefined;
      });
      return settling;
    },
  });
}
