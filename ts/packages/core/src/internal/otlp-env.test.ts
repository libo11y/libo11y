import assert from "node:assert/strict";
import { test } from "node:test";
import { DiagLogLevel, diag } from "@opentelemetry/api";
import { O11yError } from "../errors.ts";
import {
  DEFAULT_OTLP_TIMEOUT_MILLIS,
  joinOtlpSignalPath,
  type OtlpEnvProfile,
  parseOtlpHeaders,
  resolveOtlpSignalConfig,
} from "./otlp-env.ts";

const SERVER_PROFILE: OtlpEnvProfile = {
  envKeys: "full",
  urlMode: "standard",
  timeoutParseMode: "upstream-number",
  headerParseMode: "upstream-baggage",
  compressionParseMode: "case-sensitive",
  defaultEndpoint: "http://localhost:4318",
  defaultCompression: "none",
  defaultProtocol: "http/protobuf",
};

const WORKERS_PROFILE: OtlpEnvProfile = {
  envKeys: "full",
  urlMode: "standard",
  timeoutParseMode: "strict-uint",
  defaultEndpoint: "http://localhost:4318",
  defaultCompression: "none",
  defaultProtocol: "http/protobuf",
};

const WEB_DEFAULT_PROFILE: OtlpEnvProfile = {
  envKeys: "endpoint-and-protocol",
  urlMode: "resolve-relative",
  timeoutParseMode: "strict-uint",
  defaultEndpoint: undefined,
  defaultCompression: "gzip",
  defaultProtocol: "http/json",
  baseUrl: "https://app.example.com/shop/page.html",
};

const RN_PROFILE: OtlpEnvProfile = {
  envKeys: "endpoint-and-protocol",
  urlMode: "require-absolute",
  timeoutParseMode: "strict-uint",
  defaultEndpoint: undefined,
  defaultCompression: "gzip",
  defaultProtocol: "http/json",
};

test("parseOtlpHeaders supports standard and upstream-baggage modes", () => {
  assert.deepEqual(parseOtlpHeaders(undefined), {});
  assert.deepEqual(parseOtlpHeaders(""), {});
  assert.deepEqual(parseOtlpHeaders(" a = 1 ,b=x%20y,broken,c=%E0%A4%A,=v,k=v=2"), {
    a: "1",
    b: "x y",
    k: "v=2",
  });
  assert.deepEqual(parseOtlpHeaders("a=b;x,c=,authorization=Bearer%20tok", "upstream-baggage"), {
    a: "b",
    authorization: "Bearer tok",
  });
  assert.deepEqual(parseOtlpHeaders("Authorization=Bearer%20first,authorization=Bearer%20second"), {
    authorization: "Bearer second",
  });
});

test("server profile preserves shared headers on empty signal header, strips semicolons, and parses compression case-sensitively", () => {
  const traces = resolveOtlpSignalConfig(
    "traces",
    {},
    {
      OTEL_EXPORTER_OTLP_HEADERS: "a=b;ignored,authorization=Bearer%20root",
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "authorization=",
      OTEL_EXPORTER_OTLP_COMPRESSION: "none",
      OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: "GZIP",
      OTEL_EXPORTER_OTLP_TIMEOUT: "2000",
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: "-5",
    },
    SERVER_PROFILE,
  );
  assert.deepEqual(traces.headers, { a: "b", authorization: "Bearer root" });
  assert.equal(traces.compression, "none");
  assert.equal(traces.timeoutMillis, 2000);
});

test("joinOtlpSignalPath appends v1/<signal> with a single slash", () => {
  assert.equal(joinOtlpSignalPath("http://c:4318", "traces"), "http://c:4318/v1/traces");
  assert.equal(joinOtlpSignalPath("http://c:4318/otlp/", "logs"), "http://c:4318/otlp/v1/logs");
  assert.equal(joinOtlpSignalPath("http://c:4318/otlp", "metrics"), "http://c:4318/otlp/v1/metrics");
});

test("server profile resolves full env with upstream-number timeouts and invalid URL fallback", () => {
  const warnings: string[] = [];
  const logger = Object.fromEntries(
    (["error", "warn", "info", "debug", "verbose"] as const).map((level) => [
      level,
      (...args: unknown[]) => {
        if (level === "warn") warnings.push(args.join(" "));
      },
    ]),
  ) as unknown as Parameters<typeof diag.setLogger>[0];
  diag.setLogger(logger, { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true });
  try {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://shared:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "not-a-valid-url",
      OTEL_EXPORTER_OTLP_HEADERS: "x-shared=1,x-both=shared,authorization=Bearer%20a",
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-traces=1,x-both=traces",
      OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
      OTEL_EXPORTER_OTLP_TIMEOUT: "1000.5",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "DELTA",
    };

    const traces = resolveOtlpSignalConfig("traces", {}, env, SERVER_PROFILE);
    assert.equal(traces.url, "http://shared:4318/v1/traces");
    assert.deepEqual(traces.headers, {
      "x-shared": "1",
      "x-both": "traces",
      authorization: "Bearer a",
      "x-traces": "1",
    });
    assert.equal(traces.compression, "gzip");
    assert.equal(traces.timeoutMillis, 1000.5);
    assert.equal(traces.protocol, "http/protobuf");
    assert.ok(warnings.length >= 1, "invalid per-signal env URL warns");

    const metrics = resolveOtlpSignalConfig("metrics", {}, env, SERVER_PROFILE);
    assert.equal(metrics.url, "http://shared:4318/v1/metrics");
    assert.equal(metrics.protocol, "http/json");
    assert.equal(metrics.temporalityPreference, "delta");

    warnings.length = 0;
    const fallback = resolveOtlpSignalConfig(
      "logs",
      {},
      { OTEL_EXPORTER_OTLP_ENDPOINT: "not-a-url", OTEL_EXPORTER_OTLP_TIMEOUT: "0" },
      SERVER_PROFILE,
    );
    assert.equal(fallback.url, "http://localhost:4318/v1/logs");
    assert.equal(fallback.timeoutMillis, DEFAULT_OTLP_TIMEOUT_MILLIS);
    assert.ok(warnings.length >= 1, "invalid shared env URL warns");

    warnings.length = 0;
    const schemeOnly = resolveOtlpSignalConfig(
      "traces",
      {},
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://" },
      SERVER_PROFILE,
    );
    assert.equal(schemeOnly.url, "http://localhost:4318/v1/traces");
    assert.equal(warnings.length, 1, "scheme-only shared base URL must fail validation before path join");

    warnings.length = 0;
    const schemeOnlyOption = resolveOtlpSignalConfig(
      "traces",
      { endpoint: "http://" },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://env:4318" },
      SERVER_PROFILE,
    );
    assert.equal(schemeOnlyOption.url, "http://env:4318/v1/traces");
    assert.equal(warnings.length, 1, "scheme-only endpoint option falls back to valid env base URL");
  } finally {
    diag.disable();
  }
});

test("header merging across env and option layers is case-insensitive with overriding layer winning", () => {
  const metrics = resolveOtlpSignalConfig(
    "metrics",
    {
      headers: { "X-Code": "from-code", "x-sig": "from-shared-opt" },
      metrics: { headers: { "X-Sig": "from-signal-opt" } },
    },
    {
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20shared,x-code=from-env",
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: "authorization=Bearer%20metrics",
    },
    SERVER_PROFILE,
  );
  assert.deepEqual(metrics.headers, {
    authorization: "Bearer metrics",
    "X-Code": "from-code",
    "X-Sig": "from-signal-opt",
  });

  // __proto__ is stored as an own enumerable property without invoking Object.prototype.__proto__
  const protoOpt: Record<string, string> = {};
  Object.defineProperty(protoOpt, "__proto__", {
    value: "from-opt",
    writable: true,
    enumerable: true,
    configurable: true,
  });
  const withProto = resolveOtlpSignalConfig(
    "traces",
    { headers: protoOpt },
    { OTEL_EXPORTER_OTLP_HEADERS: "__PROTO__=from-env" },
    SERVER_PROFILE,
  );
  assert.equal(Object.hasOwn(withProto.headers, "__proto__"), true);
  assert.equal(Object.getOwnPropertyDescriptor(withProto.headers, "__proto__")?.value, "from-opt");
  assert.deepEqual(Object.entries(withProto.headers), [["__proto__", "from-opt"]]);
});

test("workers profile uses strict-uint timeout parsing and code options beat env", () => {
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://shared:4318",
    OTEL_EXPORTER_OTLP_TIMEOUT: "1000.5",
    OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: "2500",
    OTEL_EXPORTER_OTLP_HEADERS: "a=1,b=env",
    OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "lowmemory",
  };
  const traces = resolveOtlpSignalConfig("traces", {}, env, WORKERS_PROFILE);
  assert.equal(traces.timeoutMillis, DEFAULT_OTLP_TIMEOUT_MILLIS, "float rejected in strict-uint mode");
  const logs = resolveOtlpSignalConfig("logs", {}, env, WORKERS_PROFILE);
  assert.equal(logs.timeoutMillis, 2500);

  const overridden = resolveOtlpSignalConfig(
    "metrics",
    {
      endpoint: "http://code:4318",
      headers: { b: "shared-opt" },
      compression: "none",
      timeoutMillis: 400,
      metrics: {
        endpoint: "http://custom-metrics:9090/ingest",
        headers: { c: "sig-opt" },
        timeoutMillis: 250,
        temporalityPreference: "cumulative",
      },
    },
    env,
    WORKERS_PROFILE,
  );
  assert.equal(overridden.url, "http://custom-metrics:9090/ingest");
  assert.deepEqual(overridden.headers, { a: "1", b: "shared-opt", c: "sig-opt" });
  assert.equal(overridden.compression, "none");
  assert.equal(overridden.timeoutMillis, 250);
  assert.equal(overridden.temporalityPreference, "cumulative");
});

test("web endpoint-and-protocol profile resolves relative URLs and ignores non-endpoint/protocol env keys", () => {
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "/otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20secret",
    OTEL_EXPORTER_OTLP_COMPRESSION: "none",
    OTEL_EXPORTER_OTLP_TIMEOUT: "1234",
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
  };
  const cfg = resolveOtlpSignalConfig("traces", {}, env, WEB_DEFAULT_PROFILE);
  assert.equal(cfg.url, "https://app.example.com/otlp/v1/traces");
  assert.equal(cfg.protocol, "http/protobuf");
  assert.deepEqual(cfg.headers, {});
  assert.equal(cfg.compression, "gzip");
  assert.equal(cfg.timeoutMillis, DEFAULT_OTLP_TIMEOUT_MILLIS);
  assert.equal(cfg.temporalityPreference, "cumulative");

  const fullWeb = resolveOtlpSignalConfig("traces", {}, env, {
    ...WEB_DEFAULT_PROFILE,
    envKeys: "full",
  });
  assert.deepEqual(fullWeb.headers, { authorization: "Bearer secret" });
  assert.equal(fullWeb.compression, "none");
  assert.equal(fullWeb.timeoutMillis, 1234);
  assert.equal(fullWeb.temporalityPreference, "delta");

  const badUrl = resolveOtlpSignalConfig(
    "traces",
    { endpoint: "https://ok.example.com", tracesEndpoint: "http://[bad" },
    {},
    WEB_DEFAULT_PROFILE,
  );
  assert.equal(badUrl.url, undefined);
});

test("require-absolute profile accepts http/https and throws O11yError INVALID_OPTION otherwise", () => {
  const ok = resolveOtlpSignalConfig("traces", { endpoint: "https://otel.example.com" }, {}, RN_PROFILE);
  assert.equal(ok.url, "https://otel.example.com/v1/traces");

  const empty = resolveOtlpSignalConfig("traces", {}, {}, RN_PROFILE);
  assert.equal(empty.url, undefined);

  for (const bad of ["/relative", "ftp://otel.example.com", "not a url"]) {
    assert.throws(
      () => resolveOtlpSignalConfig("traces", { tracesEndpoint: bad }, {}, RN_PROFILE),
      (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
      bad,
    );
  }

  for (const badBase of ["http:", "https:"]) {
    assert.throws(
      () => resolveOtlpSignalConfig("traces", { endpoint: badBase }, {}, RN_PROFILE),
      (err: unknown) => err instanceof O11yError && err.code === "INVALID_OPTION",
      badBase,
    );
  }
});

test("hermetic mode skips env completely", () => {
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://env:4318",
    OTEL_EXPORTER_OTLP_HEADERS: "x-env=1",
    OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
    OTEL_EXPORTER_OTLP_TIMEOUT: "1234",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
  };
  const cfg = resolveOtlpSignalConfig("metrics", { hermetic: true }, env, SERVER_PROFILE);
  assert.equal(cfg.url, "http://localhost:4318/v1/metrics");
  assert.deepEqual(cfg.headers, {});
  assert.equal(cfg.compression, "none");
  assert.equal(cfg.timeoutMillis, DEFAULT_OTLP_TIMEOUT_MILLIS);
  assert.equal(cfg.protocol, "http/protobuf");
  assert.equal(cfg.temporalityPreference, "cumulative");
});
