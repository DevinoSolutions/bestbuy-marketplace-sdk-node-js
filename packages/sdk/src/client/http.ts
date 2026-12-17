/**
 * The one place this SDK talks to the network.
 *
 * Responsibilities, in order: build the URL from the {@link OPERATIONS} table, space requests
 * out (one shared gate per client), attach auth and content headers, enforce the timeout,
 * redact the API key out of every response body before anything else looks at it, retry a
 * rate-limited READ, and translate failures into SDK errors.
 *
 * Rate limiting (ADR 0002): every request waits for the gate, which hands out start times at
 * least `rateLimit.minIntervalMs` apart. An HTTP 429 on a READ is retried a bounded number of
 * times, honouring `Retry-After`. A 429 on a WRITE is never retried. Either way, when the
 * retry budget is spent the caller gets a {@link BestBuyRateLimitError}.
 *
 * Authentication is a raw API key in the `Authorization` header — no `Bearer` prefix, no
 * token exchange. The key is written into the request and never read back out: it appears in
 * no error, no log and no thrown value.
 */
import { OPERATIONS, type OperationName } from "../operations.js";
import {
  BestBuyNetworkError,
  BestBuyValidationError,
  type BestBuyApiError,
} from "../errors/index.js";
import { apiErrorFromResponse } from "../errors/parse-upstream.js";
import { parseRetryAfter, redact } from "../util.js";
import type { RequestOptions } from "../types.js";
import type { ResolvedConfig } from "./config.js";

/** Query values the SDK knows how to serialize. `undefined` entries are dropped. */
export type QueryValue = string | number | boolean | undefined;

/** A single outbound request, described in terms of the operations table. */
interface RequestSpec {
  operation: OperationName;
  /** Values substituted into the `{placeholder}` segments of the operation path. */
  pathParams?: Record<string, string>;
  query?: Record<string, QueryValue>;
  /** JSON request body. Mutually exclusive with `form`. */
  json?: unknown;
  /** Multipart body (file imports, inbox replies). Mutually exclusive with `json`. */
  form?: FormData;
  /**
   * `json` (default) parses the response; `text` returns it verbatim, e.g. CSV reports;
   * `binary` returns the raw bytes, e.g. message attachments. Error bodies are always read
   * (and redacted) as text, whatever this says.
   */
  accept?: "json" | "text" | "binary";
}

function fillPath(template: string, params: Record<string, string> | undefined): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === "") {
      throw new BestBuyValidationError(`Missing path parameter "${name}"`, {
        issues: [{ path: name, message: "is required", code: "invalid_type" }],
      });
    }
    return encodeURIComponent(value);
  });
}

/** Resolves after `ms`, or rejects with `signal.reason` as soon as the signal aborts. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Thin HTTP layer shared by every module API. */
export class BestBuyHttpClient {
  /** Earliest time (epoch ms) the next request may start. Advanced by {@link awaitSlot}. */
  private nextSlotAt = 0;

  constructor(private readonly config: ResolvedConfig) {}

  /** Performs the request and returns the parsed JSON body (`undefined` for 204). */
  async requestJson(spec: RequestSpec, options?: RequestOptions): Promise<unknown> {
    const { text } = await this.send(spec, options);
    if (text.trim() === "") return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BestBuyValidationError(
        `${OPERATIONS[spec.operation].method} ${OPERATIONS[spec.operation].path} returned a non-JSON body`,
        { issues: [{ path: "", message: "expected a JSON response body", code: "invalid_type" }] },
      );
    }
  }

  /** Performs the request and returns the raw response text (CSV reports, mostly). */
  async requestText(spec: RequestSpec, options?: RequestOptions): Promise<string> {
    const { text } = await this.send({ ...spec, accept: "text" }, options);
    return text;
  }

  /** Performs the request and returns the raw response bytes (attachment downloads). */
  async requestBytes(spec: RequestSpec, options?: RequestOptions): Promise<Uint8Array> {
    const { bytes } = await this.send({ ...spec, accept: "binary" }, options);
    return bytes ?? new Uint8Array();
  }

  private buildUrl(spec: RequestSpec): URL {
    const operation = OPERATIONS[spec.operation];
    const url = new URL(this.config.baseUrl + fillPath(operation.path, spec.pathParams));
    for (const [key, value] of Object.entries(spec.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    // Mirakl multi-shop users must say which shop they are acting for.
    if (this.config.shopId !== undefined && !url.searchParams.has("shop_id")) {
      url.searchParams.set("shop_id", this.config.shopId);
    }
    return url;
  }

  /**
   * Reserves the next start time on the shared gate and waits for it. The reservation is
   * synchronous, so concurrent callers are queued in call order and each gets its own slot.
   * A caller abort while waiting rejects with the abort reason (the slot stays spent).
   */
  private async awaitSlot(signal: AbortSignal | undefined): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = slot + this.config.rateLimit.minIntervalMs;
    if (slot > now) await sleep(slot - now, signal);
    else if (signal?.aborted === true) throw signal.reason;
  }

  private async send(
    spec: RequestSpec,
    options?: RequestOptions,
  ): Promise<{ status: number; text: string; bytes?: Uint8Array }> {
    const operation = OPERATIONS[spec.operation];
    const url = this.buildUrl(spec);
    const rateLimit = this.config.rateLimit;
    let attempts = 0;
    for (;;) {
      try {
        await this.awaitSlot(options?.signal);
      } catch (cause) {
        throw new BestBuyNetworkError(
          `${operation.method} ${operation.path} was aborted by the caller while waiting to be sent`,
          { timedOut: false, cause },
        );
      }
      attempts += 1;
      const result = await this.attempt(spec, url, options);
      if (result.kind === "done") return result.value;

      // Rate limited. The cool-down applies to the whole client, not just this call: other
      // callers queue behind it instead of walking into the same wall.
      const { retryAfterMs, build } = result;
      const waitMs = retryAfterMs ?? rateLimit.retryDelayMs * 2 ** (attempts - 1);
      const waitable = waitMs <= rateLimit.maxRetryWaitMs;
      if (waitable) this.nextSlotAt = Math.max(this.nextSlotAt, Date.now() + waitMs);
      // Only reads are replayed. A write that was 429'd may or may not have been applied.
      if (operation.access === "read" && waitable && attempts <= rateLimit.maxRetries) continue;
      throw build(attempts);
    }
  }

  /**
   * One request/response round trip. Returns `done` for a success, throws for every failure
   * except HTTP 429, which comes back as `rate-limited` so {@link send} can decide whether to
   * replay it.
   */
  private async attempt(
    spec: RequestSpec,
    url: URL,
    options?: RequestOptions,
  ): Promise<
    | { kind: "done"; value: { status: number; text: string; bytes?: Uint8Array } }
    | {
        kind: "rate-limited";
        retryAfterMs: number | undefined;
        build: (attempts: number) => BestBuyApiError;
      }
  > {
    const operation = OPERATIONS[spec.operation];

    const headers = new Headers({
      // Raw API key: Mirakl does NOT use a "Bearer" prefix.
      Authorization: this.config.apiKey,
      Accept:
        spec.accept === "text"
          ? "text/plain, text/csv, */*"
          : spec.accept === "binary"
            ? "application/octet-stream, */*"
            : "application/json",
      "User-Agent": this.config.userAgent,
    });

    let body: FormData | string | undefined;
    if (spec.form !== undefined) {
      // Deliberately no Content-Type header: fetch sets it with the multipart boundary.
      body = spec.form;
    } else if (spec.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(spec.json);
    }

    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      options?.signal !== undefined
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

    let response: Response;
    try {
      response = await this.config.fetch(url, {
        method: operation.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal,
      });
    } catch (cause) {
      const timedOut = timeoutSignal.aborted;
      const reason = timedOut
        ? `timed out after ${timeoutMs}ms`
        : options?.signal?.aborted === true
          ? "was aborted by the caller"
          : "failed before a response was received";
      throw new BestBuyNetworkError(
        `${operation.method} ${operation.path} ${reason}`,
        // `cause` is the fetch failure; it never carries request headers.
        { timedOut, cause },
      );
    }

    if (response.ok && spec.accept === "binary") {
      // A successful binary body is returned as-is: it is an opaque file, not an API echo, so
      // there is nothing to redact. Failures fall through to the text path below.
      return {
        kind: "done",
        value: {
          status: response.status,
          text: "",
          bytes: new Uint8Array(await response.arrayBuffer()),
        },
      };
    }

    const raw = await response.text();
    // Redact BEFORE anything reads the body: an upstream that echoes the Authorization
    // header must not be able to smuggle the key into an error, a log or a return value.
    const text = redact(raw, this.config.apiKey);
    // Best Buy's gateway sends `x-correlation-id` (VERIFIED 2026-10-10) and no `x-request-id`;
    // the latter is kept as a fallback for stock Mirakl deployments and intermediaries.
    const requestId =
      response.headers.get("x-correlation-id") ?? response.headers.get("x-request-id") ?? undefined;

    if (!response.ok) {
      const failure = {
        status: response.status,
        text,
        method: operation.method,
        path: operation.path,
        ...(requestId !== undefined ? { requestId } : {}),
      };
      if (response.status !== 429) throw apiErrorFromResponse(failure);
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), Date.now());
      return {
        kind: "rate-limited",
        retryAfterMs,
        build: (attempts) =>
          apiErrorFromResponse({
            ...failure,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            attempts,
          }),
      };
    }

    return { kind: "done", value: { status: response.status, text } };
  }
}
