/**
 * Web OTLP HTTP status classification policy, delegated to @libo11y/core/internal
 * (408/429/502/503/504 retryable, strict RFC 9110 Retry-After on 429/503).
 */
import type { HttpStatusPolicy } from "@libo11y/core/internal";

/** Shared status classification policy for web and React Native OTLP HTTP senders. */
export const WEB_STATUS_POLICY: HttpStatusPolicy = {
  retryableStatuses: [408, 429, 502, 503, 504],
  retryAfterStatuses: [429, 503],
  retryAfterMode: "strict-rfc9110",
};
