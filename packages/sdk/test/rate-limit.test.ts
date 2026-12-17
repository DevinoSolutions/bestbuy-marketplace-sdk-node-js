/**
 * Client-side pacing and HTTP 429 handling (ADR 0002). Every test runs on fake timers, so a
 * "wait 60 seconds" assertion costs microseconds, and records the (fake) clock at the moment
 * each request reached the mock transport so spacing is asserted on observed start times, not
 * on how the code is written.
 *
 * Retry-After is documented by Mirakl as a number of seconds; the HTTP-date form is accepted
 * too because intermediaries use it. Nothing here touches the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBestBuyClient } from "../src/index.js";
import {
  BestBuyApiError,
  BestBuyNetworkError,
  BestBuyRateLimitError,
  BestBuyValidationError,
} from "../src/errors/index.js";
import { createMockFetch, type MockReply, type MockRoute } from "../src/testing/index.js";
import type { BestBuyClientConfig } from "../src/types.js";
import { parseRetryAfter } from "../src/util.js";
import { sampleOffer, TEST_API_KEY } from "./helpers.js";

const START = new Date("2026-12-17T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Milliseconds since the test started, on the fake clock. */
function elapsed(): number {
  return Date.now() - START.getTime();
}

interface Rig {
  client: ReturnType<typeof createBestBuyClient>;
  /** Fake-clock offset of every request that reached the transport, in arrival order. */
  times: number[];
}

/**
 * A client on a scripted transport. `replies` answers successive requests to `method path`;
 * the last reply repeats once the script runs out.
 */
function rig(
  rateLimit: BestBuyClientConfig["rateLimit"],
  script: Record<string, MockReply[]> = {},
): Rig {
  const times: number[] = [];
  const cursors = new Map<string, number>();
  const scripted = (method: string, pathPattern: RegExp, key: string): MockRoute => ({
    method,
    pathPattern,
    reply: () => {
      times.push(elapsed());
      const replies = script[key] ?? [DEFAULT_OK[key] ?? { status: 200, body: {} }];
      const index = Math.min(cursors.get(key) ?? 0, replies.length - 1);
      cursors.set(key, (cursors.get(key) ?? 0) + 1);
      return replies[index] ?? { status: 200, body: {} };
    },
  });
  const mock = createMockFetch([
    scripted("GET", /^\/api\/account/, "account"),
    scripted("GET", /^\/api\/version/, "version"),
    scripted("GET", /^\/api\/offers(\?|$)/, "offers"),
    scripted("PUT", /^\/api\/orders\/[^/]+\/ship/, "ship"),
    scripted("POST", /^\/api\/offers$/, "offers.update"),
  ]);
  const client = createBestBuyClient({
    apiKey: TEST_API_KEY,
    fetch: mock.fetch,
    ...(rateLimit !== undefined ? { rateLimit } : {}),
  });
  return { client, times };
}

const ACCOUNT_OK: MockReply = { status: 200, body: { shop_id: 1, shop_name: "Test shop" } };
const DEFAULT_OK: Record<string, MockReply> = {
  account: ACCOUNT_OK,
  version: { status: 200, body: { version: "1.0" } },
};
const rateLimited = (retryAfter?: string): MockReply => ({
  status: 429,
  body: { message: "Too Many Requests" },
  ...(retryAfter !== undefined ? { headers: { "retry-after": retryAfter } } : {}),
});

/** Lets pending microtasks and any timers due within `ms` of fake time run. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("throttle: request spacing", () => {
  it("does not delay the first request", async () => {
    const { client, times } = rig({ minIntervalMs: 5_000 }, { account: [ACCOUNT_OK] });
    const call = client.account.get();
    await advance(0);
    expect(times).toEqual([0]);
    await call;
  });

  it("spaces consecutive requests by minIntervalMs, queuing concurrent callers in order", async () => {
    const { client, times } = rig({ minIntervalMs: 1_000 }, { account: [ACCOUNT_OK] });
    const all = Promise.all([client.account.get(), client.account.get(), client.account.get()]);
    await advance(2_000);
    await all;
    expect(times).toEqual([0, 1_000, 2_000]);
  });

  it("is on by default, at 3100 ms between request starts", async () => {
    const { client, times } = rig(undefined, { account: [ACCOUNT_OK] });
    const all = Promise.all([client.account.get(), client.account.get()]);
    await advance(3_100);
    await all;
    expect(times).toEqual([0, 3_100]);
  });

  it("does not wait extra when the caller was already slower than the interval", async () => {
    const { client, times } = rig({ minIntervalMs: 1_000 }, { account: [ACCOUNT_OK] });
    await client.account.get();
    await advance(5_000);
    const second = client.account.get();
    await advance(0);
    await second;
    expect(times).toEqual([0, 5_000]);
  });

  it("paces the pages of a listAll walk", async () => {
    const { client, times } = rig(
      { minIntervalMs: 2_000 },
      {
        offers: [
          { status: 200, body: { offers: [sampleOffer, sampleOffer], total_count: 5 } },
          { status: 200, body: { offers: [sampleOffer, sampleOffer], total_count: 5 } },
          { status: 200, body: { offers: [sampleOffer], total_count: 5 } },
        ],
      },
    );
    const walk = (async () => {
      let count = 0;
      for await (const _offer of client.offers.listAll({ max: 2 })) count += 1;
      return count;
    })();
    await advance(4_000);
    expect(await walk).toBe(5);
    expect(times).toEqual([0, 2_000, 4_000]);
  });

  it("can be switched off: rateLimit false sends everything at once", async () => {
    const { client, times } = rig(false, { account: [ACCOUNT_OK] });
    await Promise.all([client.account.get(), client.account.get(), client.account.get()]);
    expect(times).toEqual([0, 0, 0]);
  });

  it("can be switched off per knob: minIntervalMs 0 disables spacing only", async () => {
    const { client, times } = rig({ minIntervalMs: 0 }, { account: [ACCOUNT_OK] });
    await Promise.all([client.account.get(), client.account.get()]);
    expect(times).toEqual([0, 0]);
  });
});

describe("429 on a read: Retry-After and bounded retry", () => {
  it("waits the Retry-After seconds, then retries and succeeds", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0 },
      { account: [rateLimited("7"), ACCOUNT_OK] },
    );
    const call = client.account.get();
    await advance(6_999);
    expect(times).toEqual([0]);
    await advance(1);
    await expect(call).resolves.toMatchObject({ shop_id: 1 });
    expect(times).toEqual([0, 7_000]);
  });

  it("accepts Retry-After as an HTTP date", async () => {
    const date = new Date(START.getTime() + 4_000).toUTCString();
    const { client, times } = rig(
      { minIntervalMs: 0 },
      { account: [rateLimited(date), ACCOUNT_OK] },
    );
    const call = client.account.get();
    await advance(4_000);
    await call;
    expect(times).toEqual([0, 4_000]);
  });

  it("falls back to retryDelayMs, doubling per retry, when there is no Retry-After", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, retryDelayMs: 1_000, maxRetries: 3 },
      { account: [rateLimited(), rateLimited(), rateLimited(), ACCOUNT_OK] },
    );
    const call = client.account.get();
    await advance(1_000 + 2_000 + 4_000);
    await call;
    expect(times).toEqual([0, 1_000, 3_000, 7_000]);
  });

  it("stops at maxRetries and throws the typed error with the attempt count", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, maxRetries: 2 },
      { account: [rateLimited("1")] },
    );
    const settled = client.account.get().catch((error: unknown) => error);
    await advance(10_000);
    const error = await settled;
    expect(times).toEqual([0, 1_000, 2_000]);
    expect(error).toBeInstanceOf(BestBuyRateLimitError);
    expect((error as BestBuyRateLimitError).attempts).toBe(3);
    expect((error as BestBuyRateLimitError).retryAfterMs).toBe(1_000);
  });

  it("uses a default budget of 3 retries (4 requests in all)", async () => {
    const { client, times } = rig({ minIntervalMs: 0 }, { account: [rateLimited("1")] });
    const settled = client.account.get().catch((error: unknown) => error);
    await advance(60_000);
    await settled;
    expect(times).toHaveLength(4);
  });

  it("maxRetries 0 surfaces the first 429 without retrying", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, maxRetries: 0 },
      { account: [rateLimited("1"), ACCOUNT_OK] },
    );
    const settled = client.account.get().catch((error: unknown) => error);
    await advance(10_000);
    expect(await settled).toBeInstanceOf(BestBuyRateLimitError);
    expect(times).toEqual([0]);
  });

  it("does not sit through a Retry-After above maxRetryWaitMs: it surfaces at once", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, maxRetryWaitMs: 60_000 },
      { account: [rateLimited("120"), ACCOUNT_OK] },
    );
    const error = await client.account.get().catch((err: unknown) => err);
    expect(times).toEqual([0]);
    expect(error).toBeInstanceOf(BestBuyRateLimitError);
    expect((error as BestBuyRateLimitError).retryAfterMs).toBe(120_000);
    expect((error as BestBuyRateLimitError).attempts).toBe(1);
  });

  it("makes other callers queue behind the cool-down instead of walking into it", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0 },
      { account: [rateLimited("5"), ACCOUNT_OK] },
    );
    const first = client.account.get();
    await advance(0); // the 429 has been seen
    const second = client.platform.version();
    await advance(5_000);
    await Promise.all([first, second]);
    // [0] account (429), then both the retry and the version read wait out the 5 s.
    expect(times[0]).toBe(0);
    expect(times.slice(1).every((t) => t >= 5_000)).toBe(true);
  });

  it("does not retry other retryable statuses (5xx)", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0 },
      { account: [{ status: 503, body: { message: "maintenance" } }, ACCOUNT_OK] },
    );
    const error = await client.account.get().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BestBuyApiError);
    expect(error).not.toBeInstanceOf(BestBuyRateLimitError);
    expect(times).toEqual([0]);
  });
});

describe("429 on a write: never retried", () => {
  it("surfaces the typed error on the first 429 of a PUT write, even with Retry-After", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, maxRetries: 5 },
      { ship: [rateLimited("1"), { status: 204 }] },
    );
    const settled = client.orders.ship("ORDER-1").catch((error: unknown) => error);
    await advance(60_000);
    const error = await settled;
    expect(times).toEqual([0]);
    expect(error).toBeInstanceOf(BestBuyRateLimitError);
    expect((error as BestBuyRateLimitError).attempts).toBe(1);
    expect((error as BestBuyRateLimitError).status).toBe(429);
  });

  it("surfaces the typed error on the first 429 of a POST write", async () => {
    const { client, times } = rig(
      { minIntervalMs: 0, maxRetries: 5 },
      { "offers.update": [rateLimited("1"), { status: 201, body: { import_id: 1 } }] },
    );
    const settled = client.offers
      .update({
        offers: [
          {
            shop_sku: "SKU-1",
            product_id: "000000000001",
            product_id_type: "UPC-A",
            state_code: "11",
            update_delete: "update",
            price: 100.99,
            quantity: 1,
          },
        ],
      })
      .catch((error: unknown) => error);
    await advance(60_000);
    expect(await settled).toBeInstanceOf(BestBuyRateLimitError);
    expect(times).toEqual([0]);
  });

  it("still applies the cool-down to later requests after a write was rate limited", async () => {
    const { client, times } = rig({ minIntervalMs: 0 }, { ship: [rateLimited("4")] });
    await client.orders.ship("ORDER-1").catch(() => undefined);
    const next = client.account.get();
    await advance(4_000);
    await next;
    expect(times).toEqual([0, 4_000]);
  });
});

describe("BestBuyRateLimitError", () => {
  it("is a BestBuyApiError with status 429, retryable, and JSON-safe without the key", async () => {
    const { client } = rig({ minIntervalMs: 0, maxRetries: 0 }, { account: [rateLimited("9")] });
    const error = (await client.account
      .get()
      .catch((err: unknown) => err)) as BestBuyRateLimitError;
    expect(error).toBeInstanceOf(BestBuyApiError);
    expect(error.name).toBe("BestBuyRateLimitError");
    expect(error.status).toBe(429);
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBe(9_000);
    const json = JSON.stringify(error);
    expect(json).toContain('"retryAfterMs":9000');
    expect(json).toContain('"attempts":1');
    expect(json).not.toContain(TEST_API_KEY);
  });

  it("leaves retryAfterMs undefined when the response had no usable Retry-After", async () => {
    const { client } = rig({ minIntervalMs: 0, maxRetries: 0 }, { account: [rateLimited("soon")] });
    const error = (await client.account
      .get()
      .catch((err: unknown) => err)) as BestBuyRateLimitError;
    expect(error).toBeInstanceOf(BestBuyRateLimitError);
    expect(error.retryAfterMs).toBeUndefined();
  });
});

describe("abort while waiting", () => {
  it("rejects with a caller-abort network error and never sends the queued request", async () => {
    const { client, times } = rig({ minIntervalMs: 10_000 }, { account: [ACCOUNT_OK] });
    await client.account.get();
    const controller = new AbortController();
    const settled = client.account.get({ signal: controller.signal }).catch((err: unknown) => err);
    await advance(100);
    controller.abort();
    const error = await settled;
    expect(error).toBeInstanceOf(BestBuyNetworkError);
    expect((error as BestBuyNetworkError).timedOut).toBe(false);
    expect((error as BestBuyNetworkError).message).toContain("aborted by the caller");
    await advance(60_000);
    expect(times).toEqual([0]);
  });
});

describe("rateLimit configuration validation", () => {
  it("rejects negative, non-finite and non-integer values, naming each field", () => {
    expect.assertions(2);
    try {
      createBestBuyClient({
        apiKey: "k",
        rateLimit: { minIntervalMs: -1, maxRetries: 1.5, retryDelayMs: Number.NaN },
      });
    } catch (error) {
      expect(error).toBeInstanceOf(BestBuyValidationError);
      expect((error as BestBuyValidationError).issues.map((issue) => issue.path)).toEqual([
        "rateLimit.minIntervalMs",
        "rateLimit.maxRetries",
        "rateLimit.retryDelayMs",
      ]);
    }
  });

  it("rejects a non-object rateLimit other than false", () => {
    expect(() => createBestBuyClient({ apiKey: "k", rateLimit: true as unknown as false })).toThrow(
      BestBuyValidationError,
    );
  });

  it("accepts false and an empty object", () => {
    expect(() => createBestBuyClient({ apiKey: "k", rateLimit: false })).not.toThrow();
    expect(() => createBestBuyClient({ apiKey: "k", rateLimit: {} })).not.toThrow();
  });
});

describe("parseRetryAfter", () => {
  const now = START.getTime();

  it("reads whole and fractional seconds", () => {
    expect(parseRetryAfter("7", now)).toBe(7_000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("1.5", now)).toBe(1_500);
  });

  it("reads an HTTP date relative to now, and clamps a past date to 0", () => {
    expect(parseRetryAfter(new Date(now + 3_000).toUTCString(), now)).toBe(3_000);
    expect(parseRetryAfter(new Date(now - 3_000).toUTCString(), now)).toBe(0);
  });

  it("returns undefined for missing, empty and garbage values", () => {
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
    expect(parseRetryAfter("", now)).toBeUndefined();
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter("-5", now)).toBeUndefined();
  });
});
