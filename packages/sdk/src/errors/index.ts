/**
 * Error hierarchy for the SDK. Every error is JSON-safe and, by construction, free of
 * credential material: the HTTP layer redacts the API key from response text before any
 * error is built, and no error ever carries request headers.
 */

/** A single failed expectation while validating configuration or a wire payload. */
export interface BestBuyValidationIssue {
  /** Dotted path to the offending field, e.g. `offers.0.price`. */
  path: string;
  message: string;
  /** Validator code (`invalid_type`, `too_small`, ...) when one is available. */
  code?: string;
}

/** Options shared by every SDK error. */
export interface BestBuyErrorInit {
  /** Upstream correlation id, when the response carried one. */
  requestId?: string;
  cause?: unknown;
}

/**
 * Base class for every error thrown by this SDK. Catch this to handle "anything the Best Buy
 * client can fail with"; catch a subclass to distinguish transport from protocol failures.
 */
export class BestBuyError extends Error {
  readonly requestId?: string;

  constructor(message: string, init: BestBuyErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "BestBuyError";
    this.requestId = init.requestId;
  }

  toJSON(): Record<string, unknown> {
    return { name: this.name, message: this.message, requestId: this.requestId };
  }
}

/** Options for {@link BestBuyApiError}. */
export interface BestBuyApiErrorInit extends BestBuyErrorInit {
  /** Upstream error code when the body carried one (Mirakl `code` / `error_code`). */
  code?: string;
  /** Parsed response body: a JSON value when the body parsed as JSON, otherwise the text. */
  body: unknown;
}

/**
 * The API answered with a non-2xx status. `body` is the parsed response payload (already
 * redacted), `code` the upstream error code when one was present.
 */
export class BestBuyApiError extends BestBuyError {
  readonly status: number;
  readonly code?: string;
  readonly body: unknown;
  /** True for 408, 429 and 5xx — the request may succeed if retried. */
  readonly retryable: boolean;

  constructor(status: number, message: string, init: BestBuyApiErrorInit) {
    super(message, init);
    this.name = "BestBuyApiError";
    this.status = status;
    this.code = init.code;
    this.body = init.body;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), status: this.status, code: this.code, retryable: this.retryable };
  }
}

/** Options for {@link BestBuyRateLimitError}. */
export interface BestBuyRateLimitErrorInit extends BestBuyApiErrorInit {
  /** Parsed `Retry-After` in milliseconds, when the response carried a usable one. */
  retryAfterMs?: number;
  /** How many requests the SDK sent for this call before giving up (>= 1). */
  attempts?: number;
  /** HTTP method of the rate-limited operation. */
  method: string;
  /** Path TEMPLATE of the operation, e.g. `/api/orders/{order_id}/ship`; never a filled-in id. */
  path: string;
  /** SDK operation name, e.g. `orders.ship`. */
  operation: string;
}

/**
 * The API answered HTTP 429 (Too Many Requests) and the SDK did not, or could no longer,
 * retry. Extends {@link BestBuyApiError}, so existing `instanceof BestBuyApiError` handling
 * and `status === 429` checks keep working.
 *
 * Reads are retried automatically (see `rateLimit` in the client config); this error then
 * means the retry budget ran out or `Retry-After` exceeded the longest wait the client is
 * allowed. A write that gets a 429 is never retried by the SDK and always surfaces here with
 * `attempts === 1`: the SDK cannot know the platform did nothing with it, so replaying is the
 * caller's decision.
 */
export class BestBuyRateLimitError extends BestBuyApiError {
  /** Milliseconds the platform asked us to wait, when `Retry-After` was present and valid. */
  readonly retryAfterMs?: number;
  /** Requests sent for this call, including the one that produced this error. */
  readonly attempts: number;
  /** HTTP method of the rate-limited operation. */
  readonly method: string;
  /** Path template (`{placeholders}` unfilled): no order numbers, no query string. */
  readonly path: string;
  /** SDK operation name (`orders.ship`), the key into `OPERATIONS`. */
  readonly operation: string;

  constructor(message: string, init: BestBuyRateLimitErrorInit) {
    super(429, message, init);
    this.name = "BestBuyRateLimitError";
    this.retryAfterMs = init.retryAfterMs;
    this.attempts = init.attempts ?? 1;
    this.method = init.method;
    this.path = init.path;
    this.operation = init.operation;
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      retryAfterMs: this.retryAfterMs,
      attempts: this.attempts,
      method: this.method,
      path: this.path,
      operation: this.operation,
    };
  }
}

/** Options for {@link BestBuyQueueWaitError}. */
export interface BestBuyQueueWaitErrorInit extends BestBuyErrorInit {
  /** Estimated wait for a request slot when the call was refused, in milliseconds. */
  estimatedWaitMs: number;
  /** The configured `rateLimit.maxQueueWaitMs` it exceeded. */
  maxQueueWaitMs: number;
}

/**
 * The call was refused BEFORE anything was sent: the client's request queue (spacing plus any
 * rate-limit cool-down) was further away than `rateLimit.maxQueueWaitMs`. Safe to retry later
 * or on another client; nothing reached the API.
 */
export class BestBuyQueueWaitError extends BestBuyError {
  readonly estimatedWaitMs: number;
  readonly maxQueueWaitMs: number;

  constructor(message: string, init: BestBuyQueueWaitErrorInit) {
    super(message, init);
    this.name = "BestBuyQueueWaitError";
    this.estimatedWaitMs = init.estimatedWaitMs;
    this.maxQueueWaitMs = init.maxQueueWaitMs;
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      estimatedWaitMs: this.estimatedWaitMs,
      maxQueueWaitMs: this.maxQueueWaitMs,
    };
  }
}

/** Options for {@link BestBuyNetworkError}. */
export interface BestBuyNetworkErrorInit extends BestBuyErrorInit {
  /** True when the request was aborted by the SDK timeout rather than by the caller. */
  timedOut?: boolean;
}

/** The request never produced an HTTP response: DNS, TLS, socket, abort or timeout. */
export class BestBuyNetworkError extends BestBuyError {
  readonly timedOut: boolean;

  constructor(message: string, init: BestBuyNetworkErrorInit = {}) {
    super(message, init);
    this.name = "BestBuyNetworkError";
    this.timedOut = init.timedOut ?? false;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), timedOut: this.timedOut };
  }
}

/** Options for {@link BestBuyValidationError}. */
export interface BestBuyValidationErrorInit extends BestBuyErrorInit {
  issues: readonly BestBuyValidationIssue[];
}

/**
 * Input or response validation failed. Thrown for invalid client configuration, invalid
 * method arguments, and for responses that do not match the documented wire shape.
 */
export class BestBuyValidationError extends BestBuyError {
  readonly issues: readonly BestBuyValidationIssue[];

  constructor(message: string, init: BestBuyValidationErrorInit) {
    super(message, init);
    this.name = "BestBuyValidationError";
    this.issues = init.issues;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), issues: this.issues };
  }
}
