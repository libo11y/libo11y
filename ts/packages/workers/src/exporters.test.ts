import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ISerializer } from "@opentelemetry/otlp-transformer";
import { otelEnv, parseKeyValues } from "./env.ts";
import { FetchOtlpExporter, resolveSignalExport, type SignalExport, signalUrl } from "./exporters.ts";

const BYTES: ISerializer<string, unknown> = {
  serializeRequest: (s) => new TextEncoder().encode(s),
  deserializeResponse: () => ({}),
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
  });
  const traces = resolveSignalExport("traces", undefined, env);
  assert.equal(traces.url, "http://shared:4318/v1/traces");
  assert.deepEqual(traces.headers, { authorization: "Bearer a", "x-shared": "1" });
  assert.equal(traces.compression, "gzip");
  assert.equal(traces.timeoutMillis, 2500);
  assert.equal(
    resolveSignalExport("metrics", undefined, env).url,
    "http://metrics:9090/api/v1/otlp/v1/metrics",
  );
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
  const statuses = new FetchOtlpExporter(
    settings({ fetch: async () => new Response("no", { status: 503 }) }),
    "application/json",
    BYTES,
  );
  const failed = await run(statuses, "x");
  assert.equal(failed.code, ExportResultCode.FAILED);
  assert.equal(failed.error?.name, "OtlpHttpError");
  assert.match(failed.error?.message ?? "", /503/);
  assert.doesNotMatch(failed.error?.message ?? "", /collector\.test/);

  const throwing = new FetchOtlpExporter(
    settings({
      fetch: () => {
        throw new TypeError("binding gone");
      },
    }),
    "application/json",
    BYTES,
  );
  assert.equal((await run(throwing, "x")).code, ExportResultCode.FAILED);

  const rejecting = new FetchOtlpExporter(
    settings({ fetch: () => Promise.reject(new Error("network")) }),
    "application/json",
    BYTES,
  );
  assert.equal((await run(rejecting, "x")).code, ExportResultCode.FAILED);

  const unserializable = new FetchOtlpExporter(settings(), "application/json", {
    serializeRequest: () => {
      throw new Error("bad");
    },
    deserializeResponse: () => ({}),
  });
  assert.equal((await run(unserializable, "x")).code, ExportResultCode.FAILED);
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
