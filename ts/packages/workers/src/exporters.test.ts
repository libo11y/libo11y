import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import type { RetryTimers } from "@libo11y/core/internal";
import { DiagLogLevel, diag } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ISerializer } from "@opentelemetry/otlp-transformer";
import { AggregationTemporality, InstrumentType } from "@opentelemetry/sdk-metrics";
import { otelEnv, parseKeyValues } from "./env.ts";
import {
  FetchOtlpExporter,
  resolveSignalExport,
  type SignalExport,
  selectTemporality,
  signalUrl,
} from "./exporters.ts";
import { withFlushContext } from "./flush.ts";

const BYTES: ISerializer<string, unknown> = {
  serializeRequest: (s) => new TextEncoder().encode(s),
  deserializeResponse: (data) => {
    if (data.byteLength === 0) return {};
    return JSON.parse(new TextDecoder().decode(data)) as unknown;
  },
};

function settings(over: Partial<SignalExport> = {}): SignalExport {
  return {
    url: "http://collector.test/v1/traces",
    headers: {},
    compression: "none",
    timeoutMillis: 1000,
    fetch: async () => new Response(null, { status: 200 }),
    ...over,
  };
}

function run(exporter: FetchOtlpExporter<string>, body: string): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(body, resolve));
}

/** Deterministic instant-firing RetryTimers for retry tests. */
function fakeTimers(
  startNow = 10_000,
  randomValue = 0.5,
): RetryTimers & {
  nowMs: number;
  readonly delays: number[];
} {
  const delays: number[] = [];
  let nextId = 1;
  const active = new Map<number, boolean>();
  const timers = {
    nowMs: startNow,
    delays,
    now: () => timers.nowMs,
    random: () => randomValue,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      active.set(id, true);
      delays.push(ms);
      // Fire on a macrotask tick so immediate async mock fetches resolve and clear attempt timers first.
      const handle = setTimeout(() => {
        if (!active.get(id)) return;
        active.delete(id);
        timers.nowMs += ms;
        fn();
      }, 0);
      return { id, handle };
    },
    clearTimeout(token: unknown) {
      const { id, handle } = token as { id: number; handle: ReturnType<typeof setTimeout> };
      active.delete(id);
      clearTimeout(handle);
    },
  };
  return timers;
}

test("otelEnv keeps the string-valued OTEL_* bindings and nothing else", () => {
  const env = otelEnv({
    OTEL_SERVICE_NAME: "api",
    OTEL_TRACES_SAMPLER: "always_on",
    OTEL_NUMBER: 5,
    DATABASE_URL: "postgres://x",
    OTLP: { fetch: () => undefined },
  });
  assert.deepEqual(env, { OTEL_SERVICE_NAME: "api", OTEL_TRACES_SAMPLER: "always_on" });
  assert.deepEqual(otelEnv(undefined), {});
  const throwing = Object.defineProperty({}, "OTEL_BAD", {
    enumerable: true,
    get() {
      throw new Error("no");
    },
  });
  assert.deepEqual(otelEnv(throwing), {});
});

test("parseKeyValues decodes, trims and skips malformed pairs", () => {
  assert.deepEqual(parseKeyValues(" a = 1 ,b=x%20y,broken,c=%E0%A4%A,=v"), { a: "1", b: "x y" });
  assert.deepEqual(parseKeyValues(undefined), {});
});

test("signalUrl appends the signal path to a base with or without a slash", () => {
  assert.equal(signalUrl("http://c:4318", "traces"), "http://c:4318/v1/traces");
  assert.equal(signalUrl("http://c:4318/otlp/", "logs"), "http://c:4318/otlp/v1/logs");
});

test("the exporter options beat the signal variables, which beat the shared ones", () => {
  const env = otelEnv({
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://shared:4318",
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://metrics:9090/api/v1/otlp/v1/metrics",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20a,x-shared=1",
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: "authorization=Bearer%20logs",
    OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
    OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: "2500",
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "lowmemory",
  });
  const traces = resolveSignalExport("traces", undefined, env);
  assert.equal(traces.url, "http://shared:4318/v1/traces");
  assert.deepEqual(traces.headers, { authorization: "Bearer a", "x-shared": "1" });
  assert.equal(traces.compression, "gzip");
  assert.equal(traces.timeoutMillis, 2500);
  const metrics = resolveSignalExport("metrics", undefined, env);
  assert.equal(metrics.url, "http://metrics:9090/api/v1/otlp/v1/metrics");
  assert.equal(metrics.temporalityPreference, "lowmemory");
  const logs = resolveSignalExport("logs", undefined, env);
  assert.equal(logs.headers.authorization, "Bearer logs");
  assert.equal(logs.timeoutMillis, 10000);

  const fetchFn = async (): Promise<Response> => new Response(null);
  const explicit = resolveSignalExport(
    "metrics",
    {
      endpoint: "http://alloy.o11y.svc.cluster.local:4318",
      headers: { authorization: "Bearer code" },
      compression: "none",
      timeoutMillis: 300,
      fetch: fetchFn,
    },
    env,
  );
  assert.equal(explicit.url, "http://alloy.o11y.svc.cluster.local:4318/v1/metrics");
  assert.equal(explicit.headers.authorization, "Bearer code");
  assert.equal(explicit.headers["x-shared"], "1");
  assert.equal(explicit.compression, "none");
  assert.equal(explicit.timeoutMillis, 300);
  assert.equal(explicit.fetch, fetchFn);
  assert.equal(
    resolveSignalExport("traces", { endpoint: "http://a", tracesEndpoint: "http://b/t" }, env).url,
    "http://b/t",
  );
});

test("without any configuration a signal goes to localhost:4318 through the global fetch", () => {
  const s = resolveSignalExport("logs", undefined, {});
  assert.equal(s.url, "http://localhost:4318/v1/logs");
  assert.equal(s.compression, "none");
  assert.equal(s.timeoutMillis, 10000);
  assert.equal(s.temporalityPreference, "cumulative");
  assert.equal(typeof s.fetch, "function");
});

test("an export posts the serialized body with the content type and headers through the given fetch", async () => {
  const seen: Request[] = [];
  const bodies: string[] = [];
  const exporter = new FetchOtlpExporter(
    settings({
      headers: { authorization: "Bearer t" },
      fetch: async (req) => {
        seen.push(req);
        bodies.push(await req.text());
        return new Response("{}", { status: 200 });
      },
    }),
    "application/x-protobuf",
    BYTES,
  );
  const result = await run(exporter, "spans");
  assert.equal(result.code, ExportResultCode.SUCCESS);
  assert.equal(seen.length, 1);
  const req = seen[0] as Request;
  assert.equal(req.method, "POST");
  assert.equal(req.url, "http://collector.test/v1/traces");
  assert.equal(req.headers.get("content-type"), "application/x-protobuf");
  assert.equal(req.headers.get("authorization"), "Bearer t");
  assert.equal(req.headers.get("content-encoding"), null);
  assert.deepEqual(bodies, ["spans"]);
});

test("gzip compresses the body and says so", async () => {
  let raw: Uint8Array | undefined;
  let encoding: string | null = null;
  const exporter = new FetchOtlpExporter(
    settings({
      compression: "gzip",
      fetch: async (req) => {
        encoding = req.headers.get("content-encoding");
        raw = new Uint8Array(await req.arrayBuffer());
        return new Response(null, { status: 200 });
      },
    }),
    "application/json",
    BYTES,
  );
  assert.equal((await run(exporter, "logs payload")).code, ExportResultCode.SUCCESS);
  assert.equal(encoding, "gzip");
  assert.equal(gunzipSync(raw as Uint8Array).toString(), "logs payload");
});

test("a status outside 2xx, a throwing fetch and a rejecting fetch fail the export without throwing", async () => {
  const t1 = fakeTimers();
  let statusCalls = 0;
  const statuses = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: async () => {
        statusCalls++;
        return new Response("no", { status: 503 });
      },
    }),
    "application/json",
    BYTES,
    "traces",
    t1,
  );
  const failed = await run(statuses, "x");
  assert.equal(failed.code, ExportResultCode.FAILED);
  assert.equal(failed.error?.name, "OtlpHttpError");
  assert.match(failed.error?.message ?? "", /503/);
  assert.doesNotMatch(failed.error?.message ?? "", /collector\.test/);
  assert.equal(statusCalls, 3, "1 initial attempt + 2 retries");

  const t2 = fakeTimers();
  let throwCalls = 0;
  const throwing = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: () => {
        throwCalls++;
        throw new TypeError("binding gone");
      },
    }),
    "application/json",
    BYTES,
    "traces",
    t2,
  );
  assert.equal((await run(throwing, "x")).code, ExportResultCode.FAILED);
  assert.equal(throwCalls, 3);

  const t3 = fakeTimers();
  let rejectCalls = 0;
  const rejecting = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: () => {
        rejectCalls++;
        return Promise.reject(new Error("network"));
      },
    }),
    "application/json",
    BYTES,
    "traces",
    t3,
  );
  assert.equal((await run(rejecting, "x")).code, ExportResultCode.FAILED);
  assert.equal(rejectCalls, 3);

  const unserializable = new FetchOtlpExporter(settings(), "application/json", {
    serializeRequest: () => {
      throw new Error("bad");
    },
    deserializeResponse: () => ({}),
  });
  assert.equal((await run(unserializable, "x")).code, ExportResultCode.FAILED);
});

test("bounded retry succeeds on 429/502/503/504 and network errors within 2 retries", async () => {
  for (const status of [429, 502, 503, 504]) {
    const timers = fakeTimers(10_000, 0.5); // random=0.5 -> 0 jitter -> 200ms then 400ms
    let attempts = 0;
    const bodies: string[] = [];
    const exporter = new FetchOtlpExporter(
      settings({
        timeoutMillis: 5000,
        fetch: async (req) => {
          attempts++;
          bodies.push(await req.text());
          if (attempts < 3) return new Response("busy", { status });
          return new Response("{}", { status: 200 });
        },
      }),
      "application/json",
      BYTES,
      "traces",
      timers,
    );
    const result = await run(exporter, "payload");
    assert.equal(result.code, ExportResultCode.SUCCESS, `status ${status} recovered on attempt 3`);
    assert.equal(attempts, 3);
    assert.deepEqual(bodies, ["payload", "payload", "payload"]);
    // Retry sleeps are 200ms and 400ms (attempt timers are also scheduled).
    assert.ok(timers.delays.includes(200));
    assert.ok(timers.delays.includes(400));
  }

  // Network error recovers on retry 1.
  const netTimers = fakeTimers();
  let netAttempts = 0;
  const netExporter = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: async () => {
        netAttempts++;
        if (netAttempts === 1) throw new TypeError("transient socket reset");
        return new Response("{}", { status: 200 });
      },
    }),
    "application/json",
    BYTES,
    "logs",
    netTimers,
  );
  assert.equal((await run(netExporter, "log")).code, ExportResultCode.SUCCESS);
  assert.equal(netAttempts, 2);
});

test("fatal 4xx statuses (including 400 and 408) fail immediately with zero retries", async () => {
  for (const status of [400, 401, 403, 404, 408]) {
    const timers = fakeTimers();
    let attempts = 0;
    const exporter = new FetchOtlpExporter(
      settings({
        timeoutMillis: 5000,
        fetch: async () => {
          attempts++;
          return new Response("bad", { status });
        },
      }),
      "application/json",
      BYTES,
      "traces",
      timers,
    );
    const result = await run(exporter, "x");
    assert.equal(result.code, ExportResultCode.FAILED);
    assert.equal(attempts, 1, `status ${status} must not retry`);
  }
});

test("Retry-After within deadline is honored; Retry-After past deadline fails fast", async () => {
  // Retry-After: 1 (1000 ms) inside a 5000 ms budget -> sleeps 1000 ms and succeeds.
  const okTimers = fakeTimers(10_000, 0.5);
  let okAttempts = 0;
  const okExporter = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: async () => {
        okAttempts++;
        if (okAttempts === 1)
          return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
        return new Response("{}", { status: 200 });
      },
    }),
    "application/json",
    BYTES,
    "traces",
    okTimers,
  );
  assert.equal((await run(okExporter, "x")).code, ExportResultCode.SUCCESS);
  assert.equal(okAttempts, 2);
  assert.ok(okTimers.delays.includes(1000));

  // Retry-After: 10 (10000 ms) exceeds 5000 ms budget -> fails fast without retrying!
  const fastTimers = fakeTimers(10_000, 0.5);
  let fastAttempts = 0;
  const fastExporter = new FetchOtlpExporter(
    settings({
      timeoutMillis: 5000,
      fetch: async () => {
        fastAttempts++;
        return new Response("slow down", { status: 429, headers: { "retry-after": "10" } });
      },
    }),
    "application/json",
    BYTES,
    "traces",
    fastTimers,
  );
  const res = await run(fastExporter, "x");
  assert.equal(res.code, ExportResultCode.FAILED);
  assert.equal(fastAttempts, 1, "Retry-After past deadline must fail fast");
});

test("active scheduleFlush deadline caps exporter retry budget", async () => {
  const timers = fakeTimers(10_000, 0.5);
  let attempts = 0;
  const exporter = new FetchOtlpExporter(
    settings({
      // Export timeout is 10_000 ms, but active flush deadline has only 150 ms left (< 200 ms first backoff).
      timeoutMillis: 10_000,
      fetch: async () => {
        attempts++;
        return new Response("unavailable", { status: 503 });
      },
    }),
    "application/json",
    BYTES,
    "traces",
    timers,
  );
  const result = await withFlushContext({ forceMetrics: false, deadlineAt: 10_150 }, () =>
    run(exporter, "x"),
  );
  assert.equal(result.code, ExportResultCode.FAILED);
  assert.equal(attempts, 1, "first 200 ms retry exceeds remaining 150 ms flush deadline");
});

test("2xx partialSuccess warns via diag without failing the export", async () => {
  const warnings: string[] = [];
  diag.setLogger(
    {
      verbose: () => {},
      debug: () => {},
      info: () => {},
      warn: (msg: string) => warnings.push(msg),
      error: () => {},
    },
    DiagLogLevel.WARN,
  );
  try {
    const exporter = new FetchOtlpExporter(
      settings({
        fetch: async () =>
          new Response(JSON.stringify({ partialSuccess: { rejectedSpans: 3, errorMessage: "too large" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
      "application/json",
      BYTES,
      "traces",
    );
    const result = await run(exporter, "spans");
    assert.equal(result.code, ExportResultCode.SUCCESS);
    assert.ok(
      warnings.some(
        (w) => w.includes("partial success") && w.includes("rejected 3") && w.includes("too large"),
      ),
      `expected partialSuccess warning, got ${JSON.stringify(warnings)}`,
    );
  } finally {
    diag.disable();
  }
});

test("an export that outlives its deadline fails even when the fetch ignores the signal", async () => {
  const exporter = new FetchOtlpExporter(
    settings({ timeoutMillis: 20, fetch: () => new Promise<Response>(() => {}) }),
    "application/json",
    BYTES,
  );
  const started = Date.now();
  const result = await run(exporter, "x");
  assert.equal(result.code, ExportResultCode.FAILED);
  assert.equal(result.error?.name, "TimeoutError");
  assert.ok(Date.now() - started < 2000);
});

test("gzip time is deducted from the flush deadline and fails fast without sending when exhausted", async () => {
  let nowCalls = 0;
  let fetchCalled = false;
  const timers: RetryTimers = {
    now: () => {
      nowCalls++;
      // First call before gzip: t=10_000 (100 ms left before deadline 10_100).
      // Second call after gzip: t=10_250 (deadline already exhausted during compression).
      return nowCalls === 1 ? 10_000 : 10_250;
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    random: () => 0.5,
  };
  const exporter = new FetchOtlpExporter(
    settings({
      compression: "gzip",
      timeoutMillis: 5000,
      fetch: async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      },
    }),
    "application/json",
    BYTES,
    "traces",
    timers,
  );
  const result = await withFlushContext({ forceMetrics: false, deadlineAt: 10_100 }, () =>
    run(exporter, "payload to gzip"),
  );
  assert.equal(result.code, ExportResultCode.FAILED);
  assert.equal(result.error?.name, "TimeoutError");
  assert.equal(fetchCalled, false, "must not send when deadline expired during gzip");
});

test("a 503 with Retry-After: 0 and a hanging body.cancel() does not stall retry and succeeds on attempt 2", async () => {
  let attempts = 0;
  const hanging503 = {
    status: 503,
    headers: new Headers({ "retry-after": "0" }),
    body: {
      cancel: () => new Promise<void>(() => {}),
    },
  } as unknown as Response;

  const exporter = new FetchOtlpExporter(
    settings({
      timeoutMillis: 2000,
      fetch: async () => {
        attempts++;
        if (attempts === 1) return hanging503;
        return new Response("{}", { status: 200 });
      },
    }),
    "application/json",
    BYTES,
  );
  const started = Date.now();
  const result = await run(exporter, "x");
  assert.equal(result.code, ExportResultCode.SUCCESS);
  assert.equal(attempts, 2, "retried immediately despite hanging body.cancel()");
  assert.ok(Date.now() - started < 1000);
});

test("a stalled gzip compression stream fails promptly at the export deadline and on shutdown", async () => {
  const g = globalThis as { CompressionStream?: unknown };
  const original = g.CompressionStream;
  class StalledCompressionStream {
    readonly readable = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues or closes.
      },
    });
    readonly writable = new WritableStream<Uint8Array>({
      write() {},
    });
  }
  g.CompressionStream = StalledCompressionStream;
  try {
    // 1. Fails promptly at the export deadline.
    const timeoutExporter = new FetchOtlpExporter(
      settings({ compression: "gzip", timeoutMillis: 25 }),
      "application/json",
      BYTES,
    );
    const t0 = Date.now();
    const timedOut = await run(timeoutExporter, "stalled");
    assert.equal(timedOut.code, ExportResultCode.FAILED);
    assert.equal(timedOut.error?.name, "TimeoutError");
    assert.ok(Date.now() - t0 < 2000);

    // 2. Fails immediately on shutdown().
    const shutdownExporter = new FetchOtlpExporter(
      settings({ compression: "gzip", timeoutMillis: 60_000 }),
      "application/json",
      BYTES,
    );
    const pending = run(shutdownExporter, "stalled");
    await new Promise((r) => setTimeout(r, 5));
    await shutdownExporter.shutdown();
    const aborted = await pending;
    assert.equal(aborted.code, ExportResultCode.FAILED);
    assert.equal(aborted.error?.name, "TimeoutError");
  } finally {
    g.CompressionStream = original;
  }
});

test("shutdown stops the exports in flight and fails every later one", async () => {
  let signal: AbortSignal | undefined;
  const exporter = new FetchOtlpExporter(
    settings({
      timeoutMillis: 60_000,
      fetch: (req) => {
        signal = req.signal;
        return new Promise<Response>(() => {});
      },
    }),
    "application/json",
    BYTES,
  );
  const pending = run(exporter, "x");
  await new Promise((r) => setTimeout(r, 5));
  await exporter.shutdown();
  const result = await pending;
  assert.equal(result.code, ExportResultCode.FAILED);
  assert.equal(signal?.aborted, true);
  assert.equal((await run(exporter, "y")).code, ExportResultCode.FAILED);
});

test("selectTemporality follows the OpenTelemetry temporality preference table for every instrument", () => {
  const D = AggregationTemporality.DELTA;
  const C = AggregationTemporality.CUMULATIVE;
  const table: Record<
    "cumulative" | "delta" | "lowmemory",
    Record<InstrumentType, AggregationTemporality>
  > = {
    cumulative: {
      [InstrumentType.COUNTER]: C,
      [InstrumentType.OBSERVABLE_COUNTER]: C,
      [InstrumentType.HISTOGRAM]: C,
      [InstrumentType.UP_DOWN_COUNTER]: C,
      [InstrumentType.OBSERVABLE_UP_DOWN_COUNTER]: C,
      [InstrumentType.GAUGE]: C,
      [InstrumentType.OBSERVABLE_GAUGE]: C,
    },
    delta: {
      [InstrumentType.COUNTER]: D,
      [InstrumentType.OBSERVABLE_COUNTER]: D,
      [InstrumentType.HISTOGRAM]: D,
      [InstrumentType.UP_DOWN_COUNTER]: C,
      [InstrumentType.OBSERVABLE_UP_DOWN_COUNTER]: C,
      [InstrumentType.GAUGE]: D,
      [InstrumentType.OBSERVABLE_GAUGE]: D,
    },
    lowmemory: {
      [InstrumentType.COUNTER]: D,
      [InstrumentType.OBSERVABLE_COUNTER]: C,
      [InstrumentType.HISTOGRAM]: D,
      [InstrumentType.UP_DOWN_COUNTER]: C,
      [InstrumentType.OBSERVABLE_UP_DOWN_COUNTER]: C,
      [InstrumentType.GAUGE]: C,
      [InstrumentType.OBSERVABLE_GAUGE]: C,
    },
  };
  for (const [preference, row] of Object.entries(table)) {
    for (const [instrument, want] of Object.entries(row)) {
      assert.equal(
        selectTemporality(preference as keyof typeof table, instrument as InstrumentType),
        want,
        `${preference} ${instrument}`,
      );
    }
  }
});
