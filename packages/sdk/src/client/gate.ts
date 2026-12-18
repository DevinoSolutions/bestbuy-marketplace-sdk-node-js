/**
 * The per-client request gate behind `rateLimit` (ADR 0002).
 *
 * A FIFO queue of waiters. The head is released when BOTH conditions hold: at least
 * `minIntervalMs` has passed since the previous release, and any cool-down has ended. The
 * conditions are re-evaluated at release time, not when a caller joins the queue, which is
 * what makes two things true:
 *
 * - a 429 seen while callers are already queued holds those callers back too (they re-check
 *   the cool-down when their turn comes instead of firing into the same wall);
 * - a caller that aborts while queued simply leaves the queue; it never consumed a slot, so
 *   the callers behind it move up at once.
 *
 * All arithmetic uses `performance.now()` (monotonic), so a wall-clock step cannot stretch or
 * collapse a wait.
 */
import { BestBuyQueueWaitError } from "../errors/index.js";

interface Waiter {
  release: () => void;
}

/** Why {@link RequestGate.acquire} rejected without a slot. */
export class GateAbortError extends Error {
  constructor(readonly reason: unknown) {
    super("aborted while waiting for a request slot");
    this.name = "GateAbortError";
  }
}

export class RequestGate {
  private readonly queue: Waiter[] = [];
  private lastReleaseAt = Number.NEGATIVE_INFINITY;
  private coolDownUntil = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly minIntervalMs: number,
    private readonly maxQueueWaitMs: number,
  ) {}

  /** Holds every request, queued or future, until `waitMs` from now (never shortens one). */
  coolDown(waitMs: number): void {
    const until = performance.now() + waitMs;
    if (until <= this.coolDownUntil) return;
    this.coolDownUntil = until;
    this.pump(); // the head may be asleep on a deadline that just moved
  }

  /**
   * Resolves when this caller may send. Rejects with {@link GateAbortError} if `signal`
   * aborts first, or with {@link BestBuyQueueWaitError} up front when the estimated wait
   * exceeds `maxQueueWaitMs` (`context` names the request in that error).
   */
  acquire(signal: AbortSignal | undefined, context: string): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(new GateAbortError(signal.reason));
    const estimate = this.estimateWaitMs();
    if (estimate > this.maxQueueWaitMs) {
      return Promise.reject(
        new BestBuyQueueWaitError(
          `${context} would wait about ${Math.ceil(estimate)}ms for a request slot, over the ${this.maxQueueWaitMs}ms maxQueueWaitMs; not sent`,
          { estimatedWaitMs: Math.ceil(estimate), maxQueueWaitMs: this.maxQueueWaitMs },
        ),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        release: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
        reject(new GateAbortError(signal?.reason));
        if (index === 0) this.pump(); // the head left: someone else may now be due sooner
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
  }

  /** Milliseconds a caller joining now would wait: its turn at the interval, or the cool-down. */
  private estimateWaitMs(): number {
    const now = performance.now();
    const first = Math.max(this.lastReleaseAt + this.minIntervalMs, this.coolDownUntil, now);
    return first + this.queue.length * this.minIntervalMs - now;
  }

  private pump(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    for (;;) {
      const head = this.queue[0];
      if (head === undefined) return;
      const now = performance.now();
      const dueAt = Math.max(this.lastReleaseAt + this.minIntervalMs, this.coolDownUntil);
      if (dueAt > now) {
        this.timer = setTimeout(() => this.pump(), Math.ceil(dueAt - now));
        return;
      }
      this.queue.shift();
      this.lastReleaseAt = now;
      head.release();
    }
  }
}
