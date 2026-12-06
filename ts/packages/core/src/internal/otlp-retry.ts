/**
 * Shared OTLP HTTP retry classification, Retry-After parsing, backoff calculation, timer clamping,
 * and bounded retry orchestration.
 *
 * Runtime compatibility differences are explicit parameters:
 * - server: 5 retries (6 sends), pre-wait remaining timeout, upstream-lenient Retry-After,
 *   429/502/503/504, 1000..5000 ms +/-20% equal jitter, Retry-After override.
 * - web / react-native: 408/429/502/503/504, strict RFC 9110 Retry-After on 429/503 only,
 *   full jitter up to 300_000 ms, Retry-After floor capped at 3_600_000 ms.
 * - workers: max 2 retries (3 sends), shared deadline, strict RFC 9110 Retry-After,
 *   429/502/503/504, 200..1000 ms +/-20% equal jitter, Retry-After override.
 */

/** Longest delay a JS timer accepts before overflowing to 1 ms (2^31 - 1). */
export const MAX_TIMER_MILLIS: number = 2 ** 31 - 1;

/** Clamps a delay in milliseconds into [0, MAX_TIMER_MILLIS]. NaN becomes 0. */
export function clampTimerMillis(ms: number): number {
  if (Number.isNaN(ms) || ms <= 0) return 0;
  if (ms >= MAX_TIMER_MILLIS) return MAX_TIMER_MILLIS;
  return ms;
}

/** Parsing mode for the HTTP Retry-After header. */
export type RetryAfterParseMode = "strict-rfc9110" | "upstream-lenient";

const DELTA_SECONDS = /^\d+$/;

const MONTH_INDEX: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const WEEKDAY_PREFIXES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

// RFC 9110 Section 5.6.7 HTTP-date formats (exact full-string grammar; no Date.parse permissiveness).
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function daysInMonth(year: number, monthIndex: number): number {
  switch (monthIndex) {
    case 1:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
    case 3:
    case 5:
    case 8:
    case 10:
      return 30;
    default:
      return 31;
  }
}

function buildStrictUtcMillis(
  weekdayName: string,
  year: number,
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  const weekdayIndex = WEEKDAY_PREFIXES.indexOf(weekdayName.slice(0, 3) as (typeof WEEKDAY_PREFIXES)[number]);
  const monthIndex = MONTH_INDEX[monthName];
  if (weekdayIndex < 0 || monthIndex === undefined) return undefined;
  if (day < 1 || day > daysInMonth(year, monthIndex)) return undefined;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60) return undefined;
  // Validate weekday against the calendar date before adding a leap second (23:59:60 stays on the same day).
  const baseMs = Date.UTC(year, monthIndex, day, hour, minute, second === 60 ? 59 : second);
  if (new Date(baseMs).getUTCDay() !== weekdayIndex) return undefined;
  return second === 60 ? baseMs + 1000 : baseMs;
}

function compareUtcTimestamp(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  refYear: number,
  refMonthIndex: number,
  refDay: number,
  refHour: number,
  refMinute: number,
  refSecond: number,
  refMillisecond: number,
): number {
  return (
    year - refYear ||
    monthIndex - refMonthIndex ||
    day - refDay ||
    hour - refHour ||
    minute - refMinute ||
    second - refSecond ||
    -refMillisecond
  );
}

function parseStrictRfc9110Date(value: string, now: number): number | undefined {
  let m = IMF_FIXDATE.exec(value);
  if (m !== null) {
    return buildStrictUtcMillis(
      m[1] as string,
      Number(m[4]),
      m[3] as string,
      Number(m[2]),
      Number(m[5]),
      Number(m[6]),
      Number(m[7]),
    );
  }
  m = RFC850_DATE.exec(value);
  if (m !== null) {
    const weekdayName = m[1] as string;
    const monthName = m[3] as string;
    const monthIndex = MONTH_INDEX[monthName];
    if (monthIndex === undefined) return undefined;
    const day = Number(m[2]);
    const twoDigit = Number(m[4]);
    const hour = Number(m[5]);
    const minute = Number(m[6]);
    const second = Number(m[7]);
    const nowDate = new Date(now);
    const nowYear = nowDate.getUTCFullYear();
    const limitYear = nowYear + 50;
    const limitMonth = nowDate.getUTCMonth();
    const limitDay = nowDate.getUTCDate();
    const limitHour = nowDate.getUTCHours();
    const limitMinute = nowDate.getUTCMinutes();
    const limitSecond = nowDate.getUTCSeconds();
    const limitMs = nowDate.getUTCMilliseconds();
    const century = Math.floor(nowYear / 100) * 100;
    let year = century + twoDigit;
    // RFC 9110 Section 5.6.7: compare the full timestamp against now + 50 years.
    if (
      compareUtcTimestamp(
        year + 100,
        monthIndex,
        day,
        hour,
        minute,
        second,
        limitYear,
        limitMonth,
        limitDay,
        limitHour,
        limitMinute,
        limitSecond,
        limitMs,
      ) <= 0
    ) {
      year += 100;
    } else if (
      compareUtcTimestamp(
        year,
        monthIndex,
        day,
        hour,
        minute,
        second,
        limitYear,
        limitMonth,
        limitDay,
        limitHour,
        limitMinute,
        limitSecond,
        limitMs,
      ) > 0
    ) {
      year -= 100;
    }
    return buildStrictUtcMillis(weekdayName, year, monthName, day, hour, minute, second);
  }
  m = ASCTIME_DATE.exec(value);
  if (m !== null) {
    return buildStrictUtcMillis(
      m[1] as string,
      Number(m[7]),
      m[2] as string,
      Number((m[3] as string).trim()),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    );
  }
  return undefined;
}

/**
 * Parses a Retry-After header value into milliseconds relative to now.
 * - "strict-rfc9110": unsigned integer delta-seconds or strict RFC 9110 HTTP-date (IMF-fixdate,
 *   RFC 850, or asctime with real calendar validation; past dates return 0; missing, negative, or
 *   malformed values return undefined).
 * - "upstream-lenient": matches `@opentelemetry/otlp-exporter-base` (non-positive integers return -1;
 *   unparseable or past dates return 0).
 */
export function parseRetryAfter(
  headerValue: string | null | undefined,
  now: number,
  mode: RetryAfterParseMode,
): number | undefined {
  if (headerValue === undefined || headerValue === null) return undefined;
  if (mode === "upstream-lenient") {
    const seconds = Number.parseInt(headerValue, 10);
    if (Number.isInteger(seconds)) return seconds > 0 ? seconds * 1000 : -1;
    const delay = new Date(headerValue).getTime() - now;
    if (delay >= 0) return delay;
    return 0;
  }
  const v = headerValue.trim();
  if (v === "") return undefined;
  if (DELTA_SECONDS.test(v)) {
    const seconds = Number(v);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
  }
  const at = parseStrictRfc9110Date(v, now);
  if (at === undefined) return undefined;
  return Math.max(0, at - now);
}

/** Outcome of classifying an HTTP response status code. */
export type HttpStatusClassification =
  | { readonly kind: "ok" }
  | { readonly kind: "retry"; readonly retryAfterMillis?: number | undefined }
  | { readonly kind: "fatal"; readonly status: number };

/** Policy for classifying HTTP status codes and reading Retry-After. */
export interface HttpStatusPolicy {
  readonly retryableStatuses: readonly number[];
  readonly retryAfterStatuses: "all-retryable" | readonly number[];
  readonly retryAfterMode: RetryAfterParseMode;
}

/** Classifies an HTTP status code as ok (2xx), retryable (with optional Retry-After), or fatal. */
export function classifyHttpStatus(
  status: number,
  retryAfterHeader: string | null | undefined,
  policy: HttpStatusPolicy,
  now: number = Date.now(),
): HttpStatusClassification {
  if (status >= 200 && status <= 299) return { kind: "ok" };
  if (!policy.retryableStatuses.includes(status)) return { kind: "fatal", status };
  const readRetryAfter =
    policy.retryAfterStatuses === "all-retryable" || policy.retryAfterStatuses.includes(status);
  if (!readRetryAfter) return { kind: "retry" };
  const retryAfterMillis = parseRetryAfter(retryAfterHeader, now, policy.retryAfterMode);
  return retryAfterMillis === undefined ? { kind: "retry" } : { kind: "retry", retryAfterMillis };
}

/** Policy controlling exponential backoff, jitter, and Retry-After combination. */
export interface BackoffPolicy {
  readonly initialBackoffMillis: number;
  readonly maxBackoffMillis: number;
  readonly backoffMultiplier: number;
  readonly jitterMode: "equal-jitter" | "full-jitter";
  /** Fractional +/- jitter for equal-jitter (e.g. 0.2 for +/-20%). Defaults to 0.2. */
  readonly jitterRatio?: number | undefined;
  /** Whether Retry-After overrides backoff ("override") or acts as a minimum floor ("floor"). */
  readonly retryAfterMode: "override" | "floor";
  /** Optional upper bound applied to Retry-After in "floor" mode. */
  readonly maxRetryAfterMillis?: number | undefined;
}

/**
 * Computes the backoff delay in milliseconds for retry number `attempt` (1 = first retry).
 * - "equal-jitter": base * (1 + (random()*2 - 1) * jitterRatio), clamped to [0, maxBackoffMillis].
 * - "full-jitter": floor(random() * min(maxBackoffMillis, base)).
 */
export function computeBackoff(
  attempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  if (policy.jitterMode === "full-jitter") {
    const cap = Math.min(
      policy.maxBackoffMillis,
      policy.initialBackoffMillis * policy.backoffMultiplier ** exponent,
    );
    return Math.floor(random() * cap);
  }
  const ratio = policy.jitterRatio ?? 0.2;
  const jitter = random() * (2 * ratio) - ratio;
  const raw = policy.initialBackoffMillis * policy.backoffMultiplier ** exponent * (1 + jitter);
  if (!Number.isFinite(raw)) return raw < 0 ? 0 : policy.maxBackoffMillis;
  return Math.max(Math.min(raw, policy.maxBackoffMillis), 0);
}

/** Combines computed backoff with an optional parsed Retry-After value according to policy. */
export function nextRetryDelay(
  attempt: number,
  retryAfterMillis: number | undefined,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const backoff = computeBackoff(attempt, policy, random);
  if (retryAfterMillis === undefined) return backoff;
  if (policy.retryAfterMode === "override") return retryAfterMillis;
  const bounded =
    policy.maxRetryAfterMillis === undefined
      ? retryAfterMillis
      : Math.min(retryAfterMillis, policy.maxRetryAfterMillis);
  return Math.max(bounded, backoff);
}

/** Result of one send attempt handed back to retryOtlpSend. */
export type OtlpAttemptResult<T = void> =
  | { readonly status: "success"; readonly value?: T }
  | {
      readonly status: "retryable";
      readonly retryInMillis?: number | undefined;
      readonly error?: Error | undefined;
    }
  | { readonly status: "failure"; readonly error: Error };

/** Clock, timers, and RNG seam for deterministic retry tests. */
export interface RetryTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random(): number;
}

const DEFAULT_TIMERS: RetryTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
};

/** Full retry loop policy for retryOtlpSend. */
export interface OtlpRetryPolicy extends BackoffPolicy {
  /** Maximum number of retries after the initial attempt (at most maxRetries + 1 total sends). */
  readonly maxRetries: number;
  /**
   * "pre-wait-remaining": matches server's released Node loop (next attempt receives remaining
   * time computed before the backoff wait).
   * "shared-deadline": total elapsed time across waits and attempts stays within timeoutMillis.
   */
  readonly timeoutMode: "pre-wait-remaining" | "shared-deadline";
  /** Overall export timeout budget in milliseconds. */
  readonly timeoutMillis: number;
  readonly timers?: RetryTimers | undefined;
  readonly abortedError?: (() => Error) | undefined;
  readonly onRetryScheduled?:
    | ((info: {
        readonly retryInMillis: number;
        readonly remainingMillis: number;
        readonly attempt: number;
      }) => void)
    | undefined;
  readonly onRetryExceedsDeadline?:
    | ((info: {
        readonly retryInMillis: number;
        readonly remainingMillis: number;
        readonly attempt: number;
      }) => void)
    | undefined;
  readonly onFinished?:
    | ((info: {
        readonly result: OtlpAttemptResult<unknown>;
        readonly retriesUsed: number;
        readonly maxRetries: number;
      }) => void)
    | undefined;
}

function defaultAbortedError(): Error {
  return new Error("the export was aborted");
}

function waitAbortably(ms: number, timers: RetryTimers, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      resolve(false);
    };
    const timer = timers.setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, clampTimerMillis(ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs an OTLP send attempt with bounded retries, abortable clamped waits, and deadline tracking.
 * Fails fast whenever the computed wait or Retry-After exceeds the remaining deadline.
 */
export async function retryOtlpSend<T>(
  attemptFn: (remainingMillis: number, attempt: number) => Promise<OtlpAttemptResult<T>>,
  policy: OtlpRetryPolicy,
  signal?: AbortSignal,
): Promise<OtlpAttemptResult<T>> {
  const timers = policy.timers ?? DEFAULT_TIMERS;
  const abortedError = policy.abortedError ?? defaultAbortedError;
  if (signal?.aborted) return { status: "failure", error: abortedError() };

  const deadline = timers.now() + policy.timeoutMillis;
  let retries = 0;
  let result = await attemptFn(policy.timeoutMillis, 0);

  while (result.status === "retryable" && retries < policy.maxRetries) {
    retries++;
    if (signal?.aborted) return { status: "failure", error: abortedError() };
    const retryInMillis = nextRetryDelay(retries, result.retryInMillis, policy, timers.random);
    const remainingBeforeWait = deadline - timers.now();
    const exceedsDeadline =
      policy.timeoutMode === "shared-deadline"
        ? Math.max(0, retryInMillis) >= remainingBeforeWait
        : retryInMillis > remainingBeforeWait;
    if (exceedsDeadline) {
      policy.onRetryExceedsDeadline?.({
        retryInMillis,
        remainingMillis: remainingBeforeWait,
        attempt: retries,
      });
      return result;
    }
    policy.onRetryScheduled?.({
      retryInMillis,
      remainingMillis: remainingBeforeWait,
      attempt: retries,
    });
    const completed = await waitAbortably(retryInMillis, timers, signal);
    if (!completed) return { status: "failure", error: abortedError() };

    const nextTimeoutMillis =
      policy.timeoutMode === "pre-wait-remaining" ? remainingBeforeWait : deadline - timers.now();
    if (policy.timeoutMode === "shared-deadline" && nextTimeoutMillis <= 0) {
      return result;
    }
    result = await attemptFn(nextTimeoutMillis, retries);
  }

  policy.onFinished?.({ result, retriesUsed: retries, maxRetries: policy.maxRetries });
  return result;
}
