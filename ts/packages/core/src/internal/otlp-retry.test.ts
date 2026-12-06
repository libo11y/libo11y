import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BackoffPolicy,
  clampTimerMillis,
  classifyHttpStatus,
  computeBackoff,
  type HttpStatusPolicy,
  MAX_TIMER_MILLIS,
  nextRetryDelay,
  parseRetryAfter,
  type RetryTimers,
  retryOtlpSend,
} from "./otlp-retry.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

const SERVER_STATUS_POLICY: HttpStatusPolicy = {
  retryableStatuses: [429, 502, 503, 504],
  retryAfterStatuses: "all-retryable",
  retryAfterMode: "upstream-lenient",
};

const WEB_STATUS_POLICY: HttpStatusPolicy = {
  retryableStatuses: [408, 429, 502, 503, 504],
  retryAfterStatuses: [429, 503],
  retryAfterMode: "strict-rfc9110",
};

const SERVER_BACKOFF: BackoffPolicy = {
  initialBackoffMillis: 1000,
  maxBackoffMillis: 5000,
  backoffMultiplier: 1.5,
  jitterMode: "equal-jitter",
  jitterRatio: 0.2,
  retryAfterMode: "override",
};

const WEB_BACKOFF: BackoffPolicy = {
  initialBackoffMillis: 1000,
  maxBackoffMillis: 300_000,
  backoffMultiplier: 2,
  jitterMode: "full-jitter",
  retryAfterMode: "floor",
  maxRetryAfterMillis: 3_600_000,
};

const WORKERS_BACKOFF: BackoffPolicy = {
  initialBackoffMillis: 200,
  maxBackoffMillis: 1000,
  backoffMultiplier: 2,
  jitterMode: "equal-jitter",
  jitterRatio: 0.2,
  retryAfterMode: "override",
};

test("clampTimerMillis bounds delays into [0, MAX_TIMER_MILLIS]", () => {
  assert.equal(MAX_TIMER_MILLIS, 2 ** 31 - 1);
  assert.equal(clampTimerMillis(-100), 0);
  assert.equal(clampTimerMillis(Number.NaN), 0);
  assert.equal(clampTimerMillis(0), 0);
  assert.equal(clampTimerMillis(250), 250);
  assert.equal(clampTimerMillis(MAX_TIMER_MILLIS + 1), MAX_TIMER_MILLIS);
  assert.equal(clampTimerMillis(Number.POSITIVE_INFINITY), MAX_TIMER_MILLIS);
});

test("parseRetryAfter supports both strict-rfc9110 and upstream-lenient modes", () => {
  assert.equal(parseRetryAfter(undefined, NOW, "strict-rfc9110"), undefined);
  assert.equal(parseRetryAfter(null, NOW, "strict-rfc9110"), undefined);
  assert.equal(parseRetryAfter("7", NOW, "strict-rfc9110"), 7000);
  assert.equal(parseRetryAfter("0", NOW, "strict-rfc9110"), 0);
  assert.equal(parseRetryAfter(" 120 ", NOW, "strict-rfc9110"), 120_000);
  assert.equal(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW, "strict-rfc9110"), 30_000);
  assert.equal(parseRetryAfter(new Date(NOW - 30_000).toUTCString(), NOW, "strict-rfc9110"), 0);
  // Valid RFC 850 and ANSI C asctime() forms.
  assert.equal(parseRetryAfter("Wednesday, 25-Nov-26 12:00:30 GMT", NOW, "strict-rfc9110"), 30_000);
  assert.equal(parseRetryAfter("Wed Nov 25 12:00:30 2026", NOW, "strict-rfc9110"), 30_000);
  assert.equal(parseRetryAfter("Sun Nov  6 08:49:37 1994", NOW, "strict-rfc9110"), 0);
  // RFC 9110 Section 5.6.7 50-year rollover compares the full UTC timestamp, not just year.
  const jan1_2024 = Date.UTC(2024, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfter("Tuesday, 31-Dec-74 00:00:00 GMT", jan1_2024, "strict-rfc9110"), 0);
  assert.equal(
    parseRetryAfter("Monday, 01-Jan-74 00:00:00 GMT", jan1_2024, "strict-rfc9110"),
    Date.UTC(2074, 0, 1, 0, 0, 0) - jan1_2024,
  );
  assert.equal(parseRetryAfter("Tuesday, 01-Jan-74 00:00:01 GMT", jan1_2024, "strict-rfc9110"), 0);
  assert.equal(
    parseRetryAfter("Saturday, 01-Jan-00 00:00:00 GMT", Date.UTC(1999, 11, 31, 23, 59, 59), "strict-rfc9110"),
    1000,
  );
  // RFC 9110 Section 5.6.7 leap second (23:59:60) maps to the UTC boundary and validates weekday on that calendar day.
  const beforeLeap = Date.UTC(2025, 11, 31, 23, 59, 55);
  assert.equal(parseRetryAfter("Wed, 31 Dec 2025 23:59:60 GMT", beforeLeap, "strict-rfc9110"), 5000);
  assert.equal(parseRetryAfter("Wednesday, 31-Dec-25 23:59:60 GMT", beforeLeap, "strict-rfc9110"), 5000);
  assert.equal(parseRetryAfter("Wed Dec 31 23:59:60 2025", beforeLeap, "strict-rfc9110"), 5000);
  for (const bad of [
    "",
    "  ",
    "-1",
    "1.5",
    "soon",
    "12abc",
    "Infinity",
    "Wed, 25 Nov 2026 12:00:30 PST",
    "Wed, 25 Nov 2026 12:00:30 +0000",
    "Wed, 25 Nov 2026 12:00:30 GMT trailing",
    "Sun, 30 Feb 2026 12:00:30 GMT",
    "Sun, 29 Feb 2026 12:00:30 GMT",
    "Sun, 31 Apr 2026 12:00:30 GMT",
    "Wed, 25 Nov 2026 24:00:00 GMT",
    "Wed, 25 Nov 2026 12:00:61 GMT",
    // Mismatched weekdays (25 Nov 2026 is Wednesday; 31 Dec 2025 is Wednesday).
    "Thu, 25 Nov 2026 12:00:30 GMT",
    "Thursday, 25-Nov-26 12:00:30 GMT",
    "Thu Nov 25 12:00:30 2026",
    "Thu, 31 Dec 2025 23:59:60 GMT",
  ]) {
    assert.equal(parseRetryAfter(bad, NOW, "strict-rfc9110"), undefined, bad);
  }

  assert.equal(parseRetryAfter(undefined, NOW, "upstream-lenient"), undefined);
  assert.equal(parseRetryAfter("7", NOW, "upstream-lenient"), 7000);
  assert.equal(parseRetryAfter("0", NOW, "upstream-lenient"), -1);
  assert.equal(parseRetryAfter("-3", NOW, "upstream-lenient"), -1);
  assert.equal(parseRetryAfter(new Date(NOW + 90_000).toUTCString(), NOW, "upstream-lenient"), 90_000);
  assert.equal(parseRetryAfter(new Date(NOW - 90_000).toUTCString(), NOW, "upstream-lenient"), 0);
  assert.equal(parseRetryAfter("soon", NOW, "upstream-lenient"), 0);
});

test("classifyHttpStatus differentiates server and web profiles", () => {
  assert.deepEqual(classifyHttpStatus(200, null, SERVER_STATUS_POLICY, NOW), { kind: "ok" });
  assert.deepEqual(classifyHttpStatus(408, "5", SERVER_STATUS_POLICY, NOW), { kind: "fatal", status: 408 });
  assert.deepEqual(classifyHttpStatus(502, "5", SERVER_STATUS_POLICY, NOW), {
    kind: "retry",
    retryAfterMillis: 5000,
  });

  assert.deepEqual(classifyHttpStatus(408, "5", WEB_STATUS_POLICY, NOW), { kind: "retry" });
  assert.deepEqual(classifyHttpStatus(502, "5", WEB_STATUS_POLICY, NOW), { kind: "retry" });
  assert.deepEqual(classifyHttpStatus(429, "5", WEB_STATUS_POLICY, NOW), {
    kind: "retry",
    retryAfterMillis: 5000,
  });
  assert.deepEqual(classifyHttpStatus(503, "soon", WEB_STATUS_POLICY, NOW), { kind: "retry" });
  assert.deepEqual(classifyHttpStatus(400, null, WEB_STATUS_POLICY, NOW), { kind: "fatal", status: 400 });
});

test("computeBackoff matches server equal-jitter and web full-jitter exactly", () => {
  for (const [r, want] of [
    [0, [800, 1200, 1800, 2700, 4050]],
    [0.5, [1000, 1500, 2250, 3375, 5000]],
    [0.75, [1100, 1650, 2475, 3712.5, 5000]],
    [1 - 2 ** -52, [1200, 1800, 2700, 4050, 5000]],
  ] as const) {
    const got = [1, 2, 3, 4, 5].map((attempt) => computeBackoff(attempt, SERVER_BACKOFF, () => r));
    for (let i = 0; i < want.length; i++) {
      assert.ok(Math.abs((got[i] as number) - (want[i] as number)) < 1e-6);
    }
  }

  assert.equal(
    computeBackoff(1, WEB_BACKOFF, () => 1),
    1000,
  );
  assert.equal(
    computeBackoff(3, WEB_BACKOFF, () => 0.5),
    2000,
  );
  assert.equal(
    computeBackoff(30, WEB_BACKOFF, () => 1),
    300_000,
  );

  assert.equal(
    computeBackoff(1, WORKERS_BACKOFF, () => 0.5),
    200,
  );
  assert.equal(
    computeBackoff(2, WORKERS_BACKOFF, () => 0.5),
    400,
  );
  assert.equal(
    computeBackoff(4, WORKERS_BACKOFF, () => 0.5),
    1000,
  );
});

test("nextRetryDelay implements override and floor modes", () => {
  assert.equal(
    nextRetryDelay(1, 250, SERVER_BACKOFF, () => 0.5),
    250,
  );
  assert.equal(
    nextRetryDelay(1, -1, SERVER_BACKOFF, () => 0.5),
    -1,
  );
  assert.equal(
    nextRetryDelay(1, undefined, SERVER_BACKOFF, () => 0.5),
    1000,
  );

  // Web floor mode: max(min(retryAfter, 3_600_000), backoff)
  assert.equal(
    nextRetryDelay(2, 500, WEB_BACKOFF, () => 1),
    2000,
  );
  assert.equal(
    nextRetryDelay(2, 5000, WEB_BACKOFF, () => 1),
    5000,
  );
  assert.equal(
    nextRetryDelay(2, 9_999_999, WEB_BACKOFF, () => 1),
    3_600_000,
  );
});

interface FakeTimer {
  readonly ms: number;
  cleared: boolean;
  fire(): void;
}

function fakeTimers(
  start = NOW,
  random = () => 0.5,
): {
  timers: RetryTimers;
  armed: FakeTimer[];
  advance(ms: number): void;
} {
  let now = start;
  const armed: FakeTimer[] = [];
  return {
    timers: {
      now: () => now,
      random,
      setTimeout(fn, ms) {
        const entry: FakeTimer = {
          ms,
          cleared: false,
          fire: () => {
            if (!entry.cleared) fn();
          },
        };
        armed.push(entry);
        return entry;
      },
      clearTimeout(handle) {
        if (handle !== undefined) (handle as FakeTimer).cleared = true;
      },
    },
    armed,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("retryOtlpSend supports pre-wait-remaining (server 5-retry loop) and clamps timers", async () => {
  const clock = fakeTimers();
  const seenTimeouts: number[] = [];
  const sending = retryOtlpSend(
    async (remaining, attempt) => {
      seenTimeouts.push(remaining);
      if (attempt === 0) {
        clock.advance(3000);
        return { status: "retryable", retryInMillis: 2000 };
      }
      return { status: "success", value: "ok" };
    },
    {
      ...SERVER_BACKOFF,
      maxRetries: 5,
      timeoutMode: "pre-wait-remaining",
      timeoutMillis: 10_000,
      timers: clock.timers,
    },
  );
  await Promise.resolve();
  assert.equal(clock.armed.length, 1);
  assert.equal(clock.armed[0]?.ms, 2000);
  clock.advance(2000);
  clock.armed[0]?.fire();
  const result = await sending;
  assert.deepEqual(result, { status: "success", value: "ok" });
  // Pre-wait remaining was 10_000 - 3_000 = 7_000, matching server's released Node loop.
  assert.deepEqual(seenTimeouts, [10_000, 7_000]);
});

test("retryOtlpSend supports shared-deadline (workers) and fails fast when wait exceeds deadline", async () => {
  const clock = fakeTimers();
  const seenTimeouts: number[] = [];
  const sending = retryOtlpSend(
    async (remaining, attempt) => {
      seenTimeouts.push(remaining);
      if (attempt === 0) {
        clock.advance(1000);
        return { status: "retryable" };
      }
      return { status: "success", value: 42 };
    },
    {
      ...WORKERS_BACKOFF,
      maxRetries: 2,
      timeoutMode: "shared-deadline",
      timeoutMillis: 5000,
      timers: clock.timers,
    },
  );
  await Promise.resolve();
  assert.equal(clock.armed.length, 1);
  assert.equal(clock.armed[0]?.ms, 200);
  clock.advance(200);
  clock.armed[0]?.fire();
  const result = await sending;
  assert.deepEqual(result, { status: "success", value: 42 });
  // Shared deadline deducts BOTH attempt time (1000) AND wait time (200): 5000 - 1200 = 3800.
  assert.deepEqual(seenTimeouts, [5000, 3800]);

  // Retry-After exceeding remaining deadline fails fast without waiting.
  const fastFailClock = fakeTimers();
  let exceeded = false;
  const failed = await retryOtlpSend(async () => ({ status: "retryable", retryInMillis: 6000 }), {
    ...WORKERS_BACKOFF,
    maxRetries: 2,
    timeoutMode: "shared-deadline",
    timeoutMillis: 5000,
    timers: fastFailClock.timers,
    onRetryExceedsDeadline: () => {
      exceeded = true;
    },
  });
  assert.equal(failed.status, "retryable");
  assert.equal(exceeded, true);
  assert.equal(fastFailClock.armed.length, 0);

  // Boundary: retryInMillis === remainingBeforeWait also fails fast in shared-deadline mode without sleeping.
  const boundaryClock = fakeTimers();
  let boundaryExceeded = false;
  let attempts = 0;
  const boundaryResult = await retryOtlpSend(
    async () => {
      attempts++;
      return { status: "retryable", retryInMillis: 5000 };
    },
    {
      ...WORKERS_BACKOFF,
      maxRetries: 2,
      timeoutMode: "shared-deadline",
      timeoutMillis: 5000,
      timers: boundaryClock.timers,
      onRetryExceedsDeadline: () => {
        boundaryExceeded = true;
      },
    },
  );
  assert.equal(boundaryResult.status, "retryable");
  assert.equal(attempts, 1);
  assert.equal(boundaryExceeded, true);
  assert.equal(boundaryClock.armed.length, 0);
});

test("retryOtlpSend aborts cleanly during wait and clears timer", async () => {
  const clock = fakeTimers();
  const controller = new AbortController();
  const sending = retryOtlpSend(
    async () => ({ status: "retryable", retryInMillis: 1000 }),
    {
      ...WORKERS_BACKOFF,
      maxRetries: 2,
      timeoutMode: "shared-deadline",
      timeoutMillis: 5000,
      timers: clock.timers,
      abortedError: () => new Error("stopped"),
    },
    controller.signal,
  );
  await Promise.resolve();
  assert.equal(clock.armed.length, 1);
  controller.abort();
  const result = await sending;
  assert.equal(result.status, "failure");
  assert.equal(result.status === "failure" ? result.error.message : "", "stopped");
  assert.equal(clock.armed[0]?.cleared, true);
});
