/** Web OTLP HTTP status classification policy tests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyHttpStatus } from "@libo11y/core/internal";
import { WEB_STATUS_POLICY } from "./retry.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

test("the retryable statuses are the OTLP web ones", () => {
  assert.deepEqual([...WEB_STATUS_POLICY.retryableStatuses].sort(), [408, 429, 502, 503, 504]);
  for (const status of [408, 429, 502, 503, 504]) {
    assert.equal(classifyHttpStatus(status, null, WEB_STATUS_POLICY, NOW).kind, "retry", String(status));
  }
  for (const status of [400, 401, 403, 404, 413, 500]) {
    assert.equal(classifyHttpStatus(status, null, WEB_STATUS_POLICY, NOW).kind, "fatal", String(status));
  }
});

test("Retry-After is parsed strictly on 429 and 503 only", () => {
  for (const status of [429, 503]) {
    assert.deepEqual(classifyHttpStatus(status, "120", WEB_STATUS_POLICY, NOW), {
      kind: "retry",
      retryAfterMillis: 120_000,
    });
    const at = new Date(NOW + 30_000).toUTCString();
    assert.deepEqual(classifyHttpStatus(status, at, WEB_STATUS_POLICY, NOW), {
      kind: "retry",
      retryAfterMillis: 30_000,
    });
    assert.deepEqual(classifyHttpStatus(status, "soon", WEB_STATUS_POLICY, NOW), {
      kind: "retry",
    });
  }
  for (const status of [408, 502, 504]) {
    assert.deepEqual(classifyHttpStatus(status, "120", WEB_STATUS_POLICY, NOW), {
      kind: "retry",
    });
  }
});
