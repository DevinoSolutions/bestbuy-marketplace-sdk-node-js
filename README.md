# Best Buy Canada Marketplace SDK (Node.js / TypeScript)

A thin, typed, transport-independent client for the **Best Buy Canada Marketplace** seller
API — a [Mirakl](https://www.mirakl.com/) Marketplace Platform instance. Offers, products,
catalog metadata, shipping reference data and orders.

- Package: `@joinmarka/bestbuy`
- Part of [Marka](https://joinmarka.com). This is an unofficial community SDK and is not affiliated with, endorsed by, or sponsored by Best Buy.
- Runtime: Node >= 22.12, ESM only
- Runtime dependencies: `zod` (that is the whole list)

> **Documentation:** [https://docs.joinmarka.com/docs/sdks/bestbuy](https://docs.joinmarka.com/docs/sdks/bestbuy) · [all Marka SDKs](https://docs.joinmarka.com/docs/sdks)

> **Reads are live-verified; writes are verified only where the contracts doc says so.** Every
> read endpoint was called against a real Best Buy Canada seller account and its response
> shape recorded in
> [`docs/research/bestbuy-api-contracts.md`](https://github.com/DevinoSolutions/bestbuy-marketplace-sdk-node-js/blob/main/docs/research/bestbuy-api-contracts.md). Of the
> mutating endpoints, the offer batch (`offers.update`, OF24) and the product import
> (`products.importFile`, P41) are marked verified from real, owner-authorized ops writes; the
> inbox reply (`inbox.reply`, M12) and the order refund (`orders.refund`, OR28) are marked verified
> from live calls on 2026-11-18 / 2026-11-20; the
> offer file import (OF01) and the order writes (accept, ship, tracking) are still marked
> **ASSUMPTION**, derived from Mirakl's standard seller API — the operator customizes paths,
> field names and codes, so treat the first real use of one of those as a verification step,
> not as a regression test.

## Install

```bash
npm install @joinmarka/bestbuy
```

## Quick start

```ts
import { createBestBuyClient } from "@joinmarka/bestbuy";

const client = createBestBuyClient({
  apiKey: process.env.BESTBUY_API_KEY!, // raw Mirakl key, no "Bearer" prefix
  // shopId: process.env.BESTBUY_SHOP_ID,  // only for multi-shop users
});

// Cheapest possible credential check — a read.
const account = await client.account.get();
console.log(account.shop_id, account.shop_name);

// One page of offers.
const page = await client.offers.list({ max: 50 });
console.log(`${page.items.length} of ${page.totalCount} offers`);

// Every offer, paged for you.
for await (const offer of client.offers.listAll({ max: 100 })) {
  console.log(offer.shop_sku, offer.price, offer.quantity);
}
```

Response objects use Mirakl's own snake_case field names; method parameters use camelCase.
[ADR 0001](https://github.com/DevinoSolutions/bestbuy-marketplace-sdk-node-js/blob/main/docs/adr/0001-thin-fetch-client.md) explains why.

### Errors

```ts
import { BestBuyApiError, BestBuyNetworkError } from "@joinmarka/bestbuy";

try {
  await client.orders.list({ orderStateCodes: ["WAITING_ACCEPTANCE"] });
} catch (error) {
  if (error instanceof BestBuyApiError) {
    console.error(error.status, error.code, error.retryable);
  } else if (error instanceof BestBuyNetworkError) {
    console.error(error.timedOut ? "timed out" : "transport failure");
  }
}
```

The API key is redacted out of every response body before an error is built, so no error,
log line or `toJSON()` payload can carry it — even if the upstream echoes the header back.

### Rate limiting

The client paces itself and recovers from HTTP 429, with no setup. Mirakl answers "too many
requests" with a 429 and a `Retry-After` header (seconds); the SDK uses that, and treats the
header as optional because Best Buy's gateway has never been observed sending one.

```ts
const client = createBestBuyClient({
  apiKey: process.env.BESTBUY_API_KEY!,
  rateLimit: {
    minIntervalMs: 3100, // gap between request STARTS, reads and writes alike. 0 = no spacing
    maxRetries: 3, // retries of a rate-limited READ. 0 = never retry
    retryDelayMs: 5000, // wait when there is no Retry-After; doubles on each retry
    maxRetryWaitMs: 60000, // a Retry-After longer than this is not slept through
    // maxQueueWaitMs: 30000, // OPTIONAL, no limit by default: refuse (unsent) a call that
    //                        // would wait longer than this for its turn
  },
  // rateLimit: false,      // switch pacing and retrying off entirely
});
```

The four active values are the defaults, so `createBestBuyClient({ apiKey })` already behaves
this way. What that means in practice:

- **Spacing.** Consecutive requests start at least `minIntervalMs` apart; concurrent callers
  queue in order and the first request is never delayed. A `listAll` walk is paced for free.
  The gate belongs to one client instance: two clients (or two processes) do not coordinate.
- **Reads are retried on 429**, waiting for `Retry-After` (or `retryDelayMs`, doubling), at most
  `maxRetries` times. A 429 also starts a cool-down for the whole client: every request, those
  already queued included, waits it out before being sent, so one 429 does not turn into a
  burst of them.
- **Writes are never retried.** A write that got a 429 may or may not have been applied, and
  replaying one is how duplicates happen. It throws on the first 429 whatever `maxRetries` is;
  retrying is the caller's decision. "Write" means the `access` column of `OPERATIONS`. The
  `Retry-After` it carried is still recorded as a client-wide cool-down, even when it is longer
  than `maxRetryWaitMs`, so the next `ship` in a loop waits instead of drawing another 429.
- **When the budget runs out** (or `Retry-After` exceeds `maxRetryWaitMs`) the call throws
  `BestBuyRateLimitError`, a `BestBuyApiError` subclass with `status: 429`, `retryAfterMs`
  (when the header was usable), `attempts` (requests sent for the call) and the `method`,
  `path` template and `operation` name that was limited (never an id or a query string).
- **Timeouts** (`timeoutMs`, per call or per client) bound one network round trip; time spent
  waiting for a slot or a cool-down does not count. A caller `AbortSignal` is honoured while
  waiting, and an aborted call gives up its place in the queue immediately.
- **One queue per client, reads and writes together, first come first served.** A write issued
  after a bulk read loop on the same client waits behind every read already queued: after 200
  queued reads at the default spacing that is about ten minutes. For writes that must not wait
  behind reads, use **a separate client instance for writes** (it has its own queue), and/or
  pass an `AbortSignal` so the call can be abandoned. `maxQueueWaitMs` is the guard rail: a
  call whose estimated wait exceeds it is refused up front with `BestBuyQueueWaitError`,
  with nothing sent (`estimatedWaitMs`, `maxQueueWaitMs`). It is unset (no limit) by default.

```ts
import { BestBuyRateLimitError } from "@joinmarka/bestbuy";

try {
  await client.orders.ship("ORDER-1");
} catch (error) {
  if (error instanceof BestBuyRateLimitError) {
    // Not retried by the SDK. Check the order state before replaying a write.
    console.error(`rate limited, retry after ${error.retryAfterMs ?? "?"} ms`);
  }
}
```

The 3100 ms default is the pace bulk reads ran at against a live shop without a 429; Mirakl
publishes no numeric limit for this operator, and some endpoints document stricter per-endpoint
call frequencies (see [ADR 0002](https://github.com/DevinoSolutions/bestbuy-marketplace-sdk-node-js/blob/main/docs/adr/0002-client-side-throttle-and-429-handling.md)).
Raise `minIntervalMs`, or sleep between polls, when you hammer a single endpoint such as an
import-status loop.

**Testing against this client.** The default spacing is 3.1 s, so a consumer test that makes
several requests through `createMockFetch` would really sleep. Pass `rateLimit: false` when
building the client under test, or run the test on fake timers (`vi.useFakeTimers()`; the
gate uses `setTimeout` and `performance.now`, both of which fake timers replace).

### Writes

Writes are the minority of this SDK and they are marked as such everywhere:
`offers.update`, `offers.importFile`, `products.importFile`, `orders.accept`, `orders.ship`,
`orders.setTracking`, `orders.refund` and `inbox.reply` (a message to a real customer). The full classification lives in one table, in code:

```ts
import { OPERATIONS, writeOperationNames } from "@joinmarka/bestbuy";

writeOperationNames(); // ["offers.importFile", "offers.update", "orders.accept", ...]
OPERATIONS["offers.update"]; // { code: "OF24", method: "POST", path: "/api/offers", access: "write" }
```

The three import-style writes are **asynchronous**: they return an `import_id` and nothing
else. A 2xx means Mirakl accepted the batch, not that anything changed. Poll `getImport` and
read the error report:

```ts
const { import_id } = await client.offers.update({ offers: [...] });
const status = await client.offers.getImport(import_id);
if (status.has_error_report) {
  console.log(await client.offers.getImportErrorReport(import_id)); // CSV
}
```

OF24 replaces the whole offer line, so a line that leaves out the offer's `discount` deletes it.
To change one field and keep everything else (discount, logistic class, additional fields,
lead time, `all_prices`), read the offer and let the SDK rebuild the complete line:

```ts
const { items } = await client.offers.list({ sku: "MY-SKU" });
const entry = client.offers.buildUpdateFromOffer(items[0]!, { quantity: 3 }); // pure, no request
await client.offers.update({ offers: [entry] });
```

`discount` and `all_prices` (channel and volume prices) are typed on `offers.update` too. Best
Buy Canada has volume pricing switched off on the platform, so volume tiers above quantity 1
may be rejected by this operator.

## Testing without a network

```ts
import { createMockFetch } from "@joinmarka/bestbuy/testing";

const mock = createMockFetch([
  {
    method: "GET",
    pathPattern: /^\/api\/offers/,
    reply: () => ({ status: 200, body: { offers: [], total_count: 0 } }),
  },
]);

// rateLimit: false, or the client sleeps 3.1 s between the requests a test makes.
const client = createBestBuyClient({ apiKey: "test-key", fetch: mock.fetch, rateLimit: false });
```

Unmatched requests reject, so a test can never silently reach the real API.

## Read-only live tests

`packages/sdk/test/live/` contains an opt-in smoke suite that runs against the **real seller
account**. It is **READ-ONLY by construction**: every call is a GET, and
`npm run check:live-readonly` fails the build if a mutating method, a write-shaped raw request
or an ungated `describe` block ever appears there.

```bash
cp .env.example .env      # fill in BESTBUY_API_KEY
BESTBUY_LIVE_TESTS=true npm run test:live
```

Without `BESTBUY_LIVE_TESTS=true` and a key present, the suite skips cleanly. It never runs in
CI.

## Safety rules

1. **The live suite is read-only.** Enforced by `npm run check:live-readonly`, whose forbidden
   list is derived from the WRITE rows of `packages/sdk/src/operations.ts` — so it grows
   automatically with the mutating surface.
2. **No write against the real account without explicit authorization** for that specific
   write, in that specific session. Reads are fine.
3. **Secrets live in `.env` and nowhere else.** `.env` is gitignored, only `.env.example` is
   committed, and `npm run check:secrets` scans the working tree (not just the index) for
   credential-shaped values.
4. **`REPLACE` import mode is never a default.** It is the Mirakl full-overwrite mode.
5. **Order writes are irreversible.** Refusing a line cancels it; shipping cannot be undone; a
   refund (`orders.refund`) cannot be taken back and a reply (`inbox.reply`) cannot be recalled.

## Commands

```bash
npm run build            # tsc -> packages/sdk/dist
npm run typecheck        # scripts + workspaces
npm run lint             # ESLint (flat config)
npm run format:check     # Prettier
npm test                 # mocked suites only; no credentials needed
npm run check:secrets
npm run check:live-readonly
npm run verify:exports   # requires a fresh build
npm run check:deadcode   # knip
npm run docs:api         # typedoc, warnings as errors
BESTBUY_LIVE_TESTS=true npm run test:live   # READ-ONLY, needs .env
```

## Repository layout

```
packages/sdk/          @joinmarka/bestbuy
  src/operations.ts    every endpoint + READ/WRITE classification (source of truth)
  src/client/          config validation, HTTP layer
  src/errors/          error hierarchy, upstream error parsing
  src/schemas/         zod wire schemas + input guards
  src/{account,offers,products,catalog,shipping,orders}/
  src/testing/         createMockFetch
  test/                mocked suites
  test/fixtures/       sanitized live payloads (2026-09-11) used by the mocked suites
  test/live/           opt-in READ-ONLY live suite
docs/research/         API contracts (reads, OF24 and P41 VERIFIED) + public API contract
docs/adr/              architecture decisions
scripts/               secret scan, read-only guard, export verification
```

The root package is a private monorepo (`workspaces: packages/*`) so an MCP server package can
be added alongside the SDK later without restructuring.

Prefer not to write the integration yourself? Marka (https://joinmarka.com) is the hosted product from the same team.

## License

MIT
