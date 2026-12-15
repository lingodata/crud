// D280: the rate limiter. Notion allows about 3 requests per second per connection (180 per minute; 600 on Business
// and Enterprise plans), with data source queries capped at about 3 per second on their own, and one more limit per
// workspace shared by every connection. The provider paces every request evenly (one bucket for all requests, one for
// queries), in order, so that it never bursts into a shared workspace's budget; 429 and 529 answers are retried after
// the `Retry-After` Notion gives, then with exponential backoff and jitter (`client.ts`).

/** Requests paced at a fixed interval, served in the order they were asked. */
export class Pacer {
  readonly #intervalMs: number;
  #next = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(requestsPerSecond: number) {
    if (!(Number.isFinite(requestsPerSecond) && requestsPerSecond > 0)) throw new RangeError("requestsPerSecond must be a positive number");
    this.#intervalMs = 1000 / requestsPerSecond;
  }

  /** Resolves when the caller may send its request; callers resolve in call order. */
  take(signal?: AbortSignal): Promise<void> {
    const turn = this.#queue.then(async () => {
      signal?.throwIfAborted();
      const now = Date.now();
      const at = Math.max(now, this.#next);
      this.#next = at + this.#intervalMs;
      if (at > now) await sleep(at - now, signal);
    });
    // The queue never rejects: an aborted caller leaves the next one its turn.
    this.#queue = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }
}

/** A promise that resolves after `ms`, or rejects when `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The delay before retry number `attempt` (1-based) after a throttled answer: at least `retryAfterMs`, then doubling with jitter, at most 60 s. */
export function backoffMs(attempt: number, retryAfterMs: number | undefined, random: () => number = Math.random): number {
  const base = Math.min(60_000, 1000 * 2 ** (attempt - 1));
  const jittered = base / 2 + random() * (base / 2);
  return Math.max(retryAfterMs ?? 0, Math.round(jittered));
}
