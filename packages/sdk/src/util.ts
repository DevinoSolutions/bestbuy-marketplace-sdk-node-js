/** Narrows an unknown value to a plain object without using `any`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Removes every occurrence of `secret` from `text`. Used to guarantee that an API key can
 * never reach an error message, an error body, or a log line — even when the upstream
 * response echoes the `Authorization` header back to us.
 */
export function redact(text: string, secret: string): string {
  if (secret.length < 4) return text;
  return text.split(secret).join("[redacted]");
}

/**
 * Parses an HTTP `Retry-After` header into milliseconds from `nowMs`. The header is either a
 * non-negative number of seconds (Mirakl documents this form) or an HTTP date. Returns
 * `undefined` for a missing, empty or unparseable value, and never a negative number.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  // An HTTP date starts with a day name ("Wed, 21 Oct 2015 ..."). Anything else is garbage;
  // without this guard Date.parse happily reads strings like "-5" as a calendar date.
  if (!/^[A-Za-z]{3,9},?\s/.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}
