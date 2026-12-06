/**
 * Retry-After parsing and backoff, delegated to @libo11y/core/internal using the web compatibility
 * profile (408/429/502/503/504 retryable, strict RFC 9110 Retry-After on 429/503, full jitter).
 */
import {
  computeBackoff,
  parseRetryAfter as coreParseRetryAfter,
  type HttpStatusPolicy,
} from "@libo11y/core/internal";

/** The HTTP statuses worth retrying on browsers, including 408 Request Timeout. */
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** Shared status classification policy for web and React Native OTLP HTTP senders. */
export const WEB_STATUS_POLICY: HttpStatusPolicy = {
  retryableStatuses: [408, 429, 502, 503, 504],
  retryAfterStatuses: [429, 503],
  retryAfterMode: "strict-rfc9110",
};

/**
 * The delay a Retry-After header asks for, in milliseconds: delta-seconds, or an HTTP-date minus
 * now. Undefined for a missing, negative or malformed value. A date in the past is 0.
 */
export function parseRetryAfter(value: string | null | undefined, now: number): number | undefined {
  return coreParseRetryAfter(value, now, "strict-rfc9110");
}

/**
 * The delay before retry number attempts (1 for the first retry): full jitter over
 * min(maxMillis, initialMillis * 2 ** (attempts - 1)), that is random() times the cap.
 */
export function backoffDelay(
  attempts: number,
  initialMillis: number,
  maxMillis: number,
  random: () => number,
): number {
  return computeBackoff(
    attempts,
    {
      initialBackoffMillis: initialMillis,
      maxBackoffMillis: maxMillis,
      backoffMultiplier: 2,
      jitterMode: "full-jitter",
      retryAfterMode: "floor",
    },
    random,
  );
}
