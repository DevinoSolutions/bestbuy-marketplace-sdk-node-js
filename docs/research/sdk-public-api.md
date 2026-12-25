# SDK public API — `@joinmarka/bestbuy`

This document is the **binding contract** for the package's public surface. Anything not
listed here is internal and may change without notice. A future MCP server package consumes
only what is on this page.

Two automated checks keep it honest: `npm run verify:exports` loads the built entry points and
asserts the named exports exist, and `npm run docs:api` (typedoc, warnings-as-errors) fails
when a public signature references an undocumented type.

## Entry points

| Import specifier             | Contents                        |
| ---------------------------- | ------------------------------- |
| `@joinmarka/bestbuy`         | client factory, types, errors   |
| `@joinmarka/bestbuy/testing` | `createMockFetch` and its types |

## Factory

```ts
function createBestBuyClient(config: BestBuyClientConfig): BestBuyClient;
```

Validates the configuration eagerly and throws `BestBuyValidationError` listing every invalid
field. Performs no I/O and reads no environment variables — the caller owns credential
loading.

```ts
interface BestBuyClientConfig {
  apiKey: string; // raw Mirakl API key; sent as-is in Authorization
  baseUrl?: string; // default https://marketplace.bestbuy.ca
  shopId?: string | number; // adds shop_id to every request
  fetch?: typeof globalThis.fetch; // injectable transport
  timeoutMs?: number; // default 30000, per network attempt (throttle waits do not count)
  rateLimit?: BestBuyRateLimitConfig | false; // default: on; false disables pacing and retry
  userAgent?: string;
}

interface BestBuyRateLimitConfig {
  minIntervalMs?: number; // min gap between request starts, default 3100; 0 = no spacing
  maxRetries?: number; // retries of a 429'd READ, default 3; 0 = none; writes are never retried
  retryDelayMs?: number; // wait when no Retry-After, doubles per retry, default 5000
  maxRetryWaitMs?: number; // longest wait slept through, default 60000; longer surfaces at once
  maxQueueWaitMs?: number; // optional, default no limit: refuse unsent a call queued longer
}
```

Every method accepts a trailing `RequestOptions` (`{ signal?, timeoutMs? }`).

## Namespaces

```ts
interface BestBuyClient {
  readonly account: AccountApi;
  readonly offers: OffersApi;
  readonly products: ProductsApi;
  readonly catalog: CatalogApi;
  readonly shipping: ShippingApi;
  readonly orders: OrdersApi;
  readonly inbox: InboxApi;
  readonly platform: PlatformApi;
}
```

### `account`

- `get(options?): Promise<Account>` — READ (A01)

### `offers`

- `list(params?, options?): Promise<Page<Offer>>` — READ (OF21)
- `listAll(params?, options?): AsyncIterableIterator<Offer>` — READ (OF21, paged)
- `get(offerId, options?): Promise<Offer>` — READ (OF22)
- `states(options?): Promise<OfferState[]>` — READ (OF61)
- `export(params?, options?): Promise<string>` — READ (OF51, CSV; the shop's offer book incl.
  the per-zone shipping columns; active offers only unless `includeInactiveOffers`)
- `update(input, options?): Promise<ImportTicket>` — **WRITE** (OF24, async). Each line is the
  complete desired state of the offer (a full replace, not a patch); a `COMPLETE` import can
  still have every line in error, so read the `getImport` counters and `getImportErrorReport`
- `buildUpdateFromOffer(offer, changes?): OfferUpdateEntry` — pure helper (no request): restates an
  OF21/OF22 read as a COMPLETE OF24 record and applies only `changes`. Carries the active
  `discount` (so a price or quantity sync cannot wipe a promotion), channel/volume `all_prices`
  when the read has them, logistic class, lead time, additional fields, availability dates and
  the rest. The base `price` is the ORIGIN price, not the discounted top-level `price` of a
  discounted read. `changes.discount: null` / `changes.all_prices: null` drop that object on
  purpose; it never emits `update_delete: "delete"`. Throws `BestBuyValidationError` when the
  read lacks `product_sku` or `state_code` and `changes` does not supply them. Hand the result to
  `update`
- `importFile(input, options?): Promise<ImportTicket>` — **WRITE** (OF01, async)
- `getImport(importId, options?): Promise<OfferImportStatus>` — READ (OF02)
- `getImportErrorReport(importId, options?): Promise<string>` — READ (OF03, CSV)

### `products`

- `search(params, options?): Promise<Page<Product>>` — READ (P31)
- `offers(params, options?): Promise<ProductWithOffers[]>` — READ (P11). Every seller's offers on
  the given `productIds` / `references` (at most 100 each, not paged); `allOffers: true` to
  include inactive offers. The competitor-visibility read
- `importFile(input, options?): Promise<ImportTicket>` — **WRITE** (P41, async). Verified with a
  comma-delimited operator-layout CSV and `operatorFormat: true`; `COMPLETE` is not success,
  read `integration_details` and the reports
- `getImport(importId, options?): Promise<ProductImportStatus>` — READ (P42)
- `getImportErrorReport(importId, options?): Promise<string>` — READ (P44, CSV)
- `getNewProductReport(importId, options?): Promise<string>` — READ (P45, CSV)
- `getTransformedFile(importId, options?): Promise<string>` — READ (P46, CSV; 404 unless
  `has_transformed_file`)
- `getTransformationErrorReport(importId, options?): Promise<string>` — READ (P47, CSV; 404
  unless `has_transformation_error_report`)

### `catalog`

- `hierarchies(params?, options?): Promise<Hierarchy[]>` — READ (H11)
- `attributes(params?, options?): Promise<ProductAttribute[]>` — READ (PM11)
- `valueLists(params?, options?): Promise<ValueList[]>` — READ (VL11)
- `additionalFields(params?, options?): Promise<AdditionalFieldDefinition[]>` — READ (AF01)

### `shipping`

- `methods(options?): Promise<ShippingCarrier[]>` — READ (SH21, carriers)
- `zones(options?): Promise<ShippingZone[]>` — READ (SH11)
- `types(options?): Promise<ShippingType[]>` — READ (SH12, shipping methods)
- `logisticClasses(options?): Promise<LogisticClass[]>` — READ (SH31)
- `configuration(options?): Promise<ShippingConfiguration>` — READ (SH42; lead time, delivery
  times, cut-offs)
- `charges(options?): Promise<ShippingCharges>` — READ (SH52; the shipping-charge grid)

### `inbox`

- `threads(params?, options?): Promise<InboxThreadList>` — READ (M11). Seek-paginated
  (`next_page_token`); `withMessages` includes customer-written message bodies
- `thread(threadId, options?): Promise<InboxThread>` — READ (M10); read a thread back after a reply
- `reply(threadId, input, options?): Promise<InboxReplyReceipt>` — **WRITE** (M12). Multipart
  `message_input` JSON part, answers `{ message_id, thread_id }` (`{ body, to }`, `to` defaults to a `CUSTOMER`); the message reaches a
  real customer and cannot be recalled. No attachments
- `downloadAttachment(attachmentId, options?): Promise<Uint8Array>` — READ (M13); raw bytes

### `platform`

- `version(options?): Promise<string>` — READ (V01)
- `configuration(options?): Promise<PlatformConfiguration>` — READ (PC01)
- `locales(options?): Promise<PlatformLocale[]>` — READ (L01)

### `orders`

- `list(params?, options?): Promise<Page<Order>>` — READ (OR11)
- `listAll(params?, options?): AsyncIterableIterator<Order>` — READ (OR11, paged)
- `get(orderId, options?): Promise<Order>` — READ (OR12). A REDUCED view: lines have no `taxes`,
  `shipping_taxes` or `refunds`, and the order no `currency_iso_code`. For a refund, read the order
  with `list({ orderIds: [id] })` (OR11, `order_ids` filter)
- `accept(orderId, input, options?): Promise<void>` — **WRITE** (OR21)
- `ship(orderId, options?): Promise<void>` — **WRITE** (OR24)
- `setTracking(orderId, input, options?): Promise<void>` — **WRITE** (OR23)
- `buildFullRefund(order, orderLineId, reasonCode): OrderRefundInput` — pure helper (no request):
  the `refund` input for one whole line, copying EVERY line tax and shipping tax (zeros included,
  OR28 answers 400 otherwise). `order` must come from `list({ orderIds })`
- `refund(input, options?): Promise<OrderRefundResult>` — **WRITE** (OR28). `input` is
  `{ orderTaxMode?, refunds: [{ orderLineId, quantity, amount, currencyIsoCode, reasonCode,
shippingAmount?, taxes?, shippingTaxes?, excludedFromShipment?, fees?, taxLegalNotice? }] }`;
  tax amounts go on the wire as strings with two decimals. Irreversible

## Naming convention

Inputs are camelCase (`offerStateCodes`, `startUpdateDate`); response objects and the offer
records passed to `offers.update` keep their Mirakl snake_case field names. See ADR 0001 for
why, and `docs/research/bestbuy-api-contracts.md` for each shape.

Read and write shapes are not always symmetric upstream, and the SDK mirrors that rather than
papering over it: an offer's `logistic_class` is an object (`{ code, label }`) on a read and a
bare code string on an `offers.update` record, a discount is `discount_price` on a read
(`OfferDiscount`) but `price` on a write (`OfferDiscountInput`), and a custom field is
`{ code, type, value }` on a read (`AdditionalField`) but `{ code, value }` on a write
(`AdditionalFieldInput`).

`offers.update` records may carry `discount` (`OfferDiscountInput`) and `all_prices`
(`OfferAllPricesInput[]`, with `volume_prices`), validated before sending. OF24 replaces the
whole line, so a record WITHOUT `discount` deletes the offer's discount: read the offer and use
`offers.buildUpdateFromOffer` rather than hand-building a price or quantity change. Best Buy
Canada has volume pricing switched off platform-side, so `volume_prices` tiers above quantity 1
may be rejected by this operator (a line error in the OF03 report).

`offers.update` records carry `offer_additional_fields`. Best Buy rejects every line that omits
`manufacturer-warranty`; read the required set from `catalog.additionalFields({ entities:
["OFFER"] })` rather than hardcoding it.

## Pagination

```ts
interface Page<T> {
  items: T[];
  totalCount: number;
  offset: number;
  max: number;
}
```

`MAX_PAGE_SIZE` (100) and `DEFAULT_PAGE_SIZE` (100) are exported. A `max` outside 1..100 or a
negative `offset` throws `BestBuyValidationError` before any request is sent. The `listAll`
iterators stop at the reported `total_count`, on an empty page, or on a short page — whichever
comes first.

## Operation table

```ts
const OPERATIONS: Record<OperationName, OperationSpec>; // code, method, path, access
function isWriteOperation(name: OperationName): boolean;
function writeOperationNames(): OperationName[];
```

Exported so callers (and the repo's own read-only guard) can reason about which methods
mutate the account without hardcoding a second list.

## Errors

```
BestBuyError
├── BestBuyApiError        status, code?, body, retryable, requestId?
│   └── BestBuyRateLimitError  (HTTP 429) retryAfterMs?, attempts, method, path, operation
├── BestBuyQueueWaitError  estimatedWaitMs, maxQueueWaitMs (refused before sending)
├── BestBuyNetworkError    timedOut
└── BestBuyValidationError issues[]
```

Every error is JSON-safe via `toJSON()` and free of credential material: the API key is
redacted out of response text before any error is constructed.

## Dates

```ts
function parseMiraklDate(value: string | null | undefined): Date | undefined;
function formatMiraklDate(value: Date | string): string;
```

Timestamps are returned as strings exactly as received; these helpers are opt-in.

## Testing helpers

```ts
function createMockFetch(routes: readonly MockRoute[]): MockFetch;
```

Route-table-driven mock `fetch` that records calls (method, URL, headers, JSON body, multipart
form) and rejects unmatched requests, so a test can never reach the real network.

## Constants

`SDK_VERSION`, `MAX_PAGE_SIZE`, `DEFAULT_PAGE_SIZE`.
