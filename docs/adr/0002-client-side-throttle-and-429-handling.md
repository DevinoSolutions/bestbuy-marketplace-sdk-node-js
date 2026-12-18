# ADR 0002 — Client-side request spacing and HTTP 429 handling

**Status**: accepted · 2026-12-17 (owner-approved the same day) · supersedes the "no throttling,
no retrying" consequence in [ADR 0001](./0001-thin-fetch-client.md)

## Context

ADR 0001 shipped the client with no pacing and no retry, on the grounds that the real rate
limit was unknown and a blind retry of a write can duplicate it. Both reasons were sound at the
time. Since then:

- An internal usage audit (2026-12-15) found well over a hundred ad-hoc scripts that
  re-implemented Best Buy reads with raw `fetch` after the SDK wrapped the same endpoints. Each
  carried its own "one request per 3.1 s, stop on 429" gate. The SDK's only rate-limit feature
  was `BestBuyApiError.retryable === true` on a 429, which tells the caller to slow down and
  gives it nothing to do so with. Every bulk read through the SDK therefore had to be paced by
  hand, and people went around the SDK instead.
- Mirakl's seller API reference now says what a 429 looks like (see "What is documented"
  below), and about 100 live reads at 3.1-3.3 s spacing across two verification passes never
  drew one.

## What is documented, and what is not

Verified against Mirakl's published seller API reference
(<https://developer.mirakl.com/content/product/mmp/rest/seller/openapi3>, read 2026-12-17):

- Too many calls can draw HTTP `429 Too Many Requests`, and the response carries a
  `Retry-After` header holding the number of seconds to wait before the next request.
- Each endpoint publishes a recommended and a maximum call frequency. Example: P11
  (`products.offers`) is "recommended every 1 minute, maximum 5 per minute". Our own contracts
  document records OF61 and SH12 as "once per day".

**Not** documented, and therefore not assumed here:

- Any numeric global limit for this operator (Best Buy Canada). The 2026-10-10 live passes saw
  no `Retry-After` or `x-ratelimit-*` header on any 2xx or 4xx response, and no 429.
- Whether Best Buy's gateway always sends `Retry-After` on a 429. The SDK therefore treats the
  header as optional and has a fallback delay.
- The window the limit is counted over. Another Mirakl API reference describes its 429 as "too
  many requests in the last hour"; nothing says that applies here.

## Decision

**One gate per client, on by default.** Every request, read or write, waits in one FIFO queue.
The head is released when at least `rateLimit.minIntervalMs` (default **3100 ms**) has passed
since the previous release and any cool-down has ended; both are checked at release time, not
when the caller joins the queue. The first request is never delayed. Time is measured with
`performance.now()` (monotonic), so a wall-clock step cannot stretch or collapse a wait. The
default is the pace the raw scripts converged on, and it is **not** derived from the
per-endpoint maximums above: for some endpoints (P11's 5 per minute, the once-a-day reference
reads) 3.1 s is faster than Mirakl's own guidance. The live passes read P11 and the others at
3.3 s without a 429, so the documented maximums are evidently not enforced to the letter, but a
caller that polls one endpoint repeatedly (an import-status loop, say) should still follow
that endpoint's guidance and raise `minIntervalMs` or sleep between polls. It is a constructor
option, not a constant.

**A 429 on a read is retried, boundedly.** The retry waits for `Retry-After` when present and
valid (seconds or an HTTP date), otherwise for `retryDelayMs` (default 5000) doubled per
retry. At most `maxRetries` (default 3) retries are made. A wait longer than `maxRetryWaitMs`
(default 60000) is not slept through: the error surfaces at once with `retryAfterMs` set, and
the caller decides.

**A 429 on a write is never retried.** "Read" and "write" are the `access` column of
`operations.ts`, the same table the live-test guard uses, not the HTTP verb. A write that was
rate limited may or may not have been applied, and replaying one is how duplicate shipments and
duplicate refunds happen. It surfaces as an error on the first 429, whatever `maxRetries` says.

**A 429 cools the whole client, queued callers included.** Whenever a 429 carries a usable
`Retry-After`, the client records a cool-down of exactly that long, regardless of whether the
call is a read or a write, whether it will be replayed, and whether the wait is short enough to
sleep through (a write that gets `Retry-After: 120` is surfaced at once and not replayed, but
the next request still waits the 120 s). Without a header, the fallback delay is recorded only
when it is within `maxRetryWaitMs`. Because the gate checks the cool-down when each caller
reaches the front, requests already queued behind the one that drew the 429 wait it out too
and do not each burn a retry.

**An aborted caller leaves the queue.** A call whose `AbortSignal` fires while it waits is
removed and consumes no slot, so the callers behind it move up at once; it rejects with a
`BestBuyNetworkError` (`timedOut: false`).

**The queue is shared by reads and writes, first come first served, and can be bounded.** A
write issued after a bulk read loop waits behind it. `rateLimit.maxQueueWaitMs` (default: no
limit, so behaviour is unchanged) refuses a call up front, unsent, with `BestBuyQueueWaitError`
when its estimated wait exceeds the limit. The recommended pattern for writes that must not
queue behind reads is a separate client instance (its own queue) and/or a caller `AbortSignal`.
A replay that can no longer get a slot within `maxQueueWaitMs` surfaces the 429 that caused it.

**A typed error.** `BestBuyRateLimitError extends BestBuyApiError`: `status` is 429,
`retryable` stays true, and it adds `retryAfterMs` (when the header was usable), `attempts`
(requests sent for the call) and `method`, `path` (the template, never a filled-in id) and
`operation` (the `OPERATIONS` key). Existing `instanceof BestBuyApiError` handling keeps working.

**Off switch.** `rateLimit: false` disables pacing and retrying entirely. Individual knobs can
be zeroed (`minIntervalMs: 0`, `maxRetries: 0`).

**Timeouts are per attempt.** `timeoutMs` bounds one network round trip. Time spent waiting for
a slot or a cool-down does not count against it. A caller `AbortSignal` is honoured while
waiting and rejects with a `BestBuyNetworkError` (`timedOut: false`).

## Consequences

- A bulk read loop (`listAll`, per-SKU lookups) is paced for free, and a 429 mid-loop recovers
  instead of killing the run. At the default, a 100-page `listAll` takes about five minutes,
  and anything else issued on the same client meanwhile (writes included) queues behind it.
  That is the cost of not tripping the limit; raise or zero `minIntervalMs` where the endpoint
  is known to tolerate more.
- The gate is per client instance. Two clients, or two processes, do not coordinate. A script
  that needs a global budget must share one client.
- Tests built on `createMockFetch` that issue several requests should pass `rateLimit: false`
  (the repo's own `test/helpers.ts` harness does) or use fake timers, otherwise they sleep for
  real. The new behaviour is covered on fake timers in `test/rate-limit.test.ts`.
- The default interval is an observation, not a documented quota. If a live run ever draws a
  429 at the default, record it in `docs/research/bestbuy-api-contracts.md` §9 and move the
  default.
- Still out of scope: retrying 5xx or network errors, and any concurrency limit other than
  the spacing above. Adding either deserves its own decision.
