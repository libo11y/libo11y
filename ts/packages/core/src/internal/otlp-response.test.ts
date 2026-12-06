import assert from "node:assert/strict";
import { test } from "node:test";
import { DiagLogLevel, diag } from "@opentelemetry/api";
import {
  JsonLogsSerializer,
  JsonMetricsSerializer,
  JsonTraceSerializer,
  ProtobufTraceSerializer,
} from "@opentelemetry/otlp-transformer";
import { inspectPartialSuccess, readBoundedResponseBytes } from "./otlp-response.ts";

function captureWarnings(fn: () => void): string[] {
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
    fn();
  } finally {
    diag.disable();
  }
  return warnings;
}

test("inspectPartialSuccess logs diag.warn on rejected items across traces, metrics, and logs", () => {
  const enc = new TextEncoder();
  const warnings = captureWarnings(() => {
    const traceInfo = inspectPartialSuccess(
      "traces",
      200,
      enc.encode(JSON.stringify({ partialSuccess: { rejectedSpans: 3, errorMessage: "too many attrs" } })),
      JsonTraceSerializer,
    );
    assert.deepEqual(traceInfo, { rejected: 3, errorMessage: "too many attrs" });

    const metricInfo = inspectPartialSuccess(
      "metrics",
      200,
      enc.encode(JSON.stringify({ partialSuccess: { rejectedDataPoints: "5" } })),
      JsonMetricsSerializer,
    );
    assert.deepEqual(metricInfo, { rejected: 5 });

    const logInfo = inspectPartialSuccess(
      "logs",
      202,
      enc.encode(JSON.stringify({ partialSuccess: { errorMessage: "rate limited" } })),
      JsonLogsSerializer,
    );
    assert.deepEqual(logInfo, { rejected: 0, errorMessage: "rate limited" });
  });

  assert.equal(warnings.length, 3);
  assert.match(warnings[0] ?? "", /traces.*rejected 3.*too many attrs/);
  assert.match(warnings[1] ?? "", /metrics.*rejected 5/);
  assert.match(warnings[2] ?? "", /logs.*rate limited/);
});

test("inspectPartialSuccess decodes protobuf partialSuccess responses", () => {
  // ExportTraceServiceResponse { partial_success (field 1, len): { rejected_spans (field 1, varint): 2, error_message (field 2, len): "bad" } }
  const inner = Uint8Array.of(0x08, 0x02, 0x12, 0x03, 0x62, 0x61, 0x64);
  const outer = Uint8Array.of(0x0a, inner.length, ...inner);
  const warnings = captureWarnings(() => {
    const info = inspectPartialSuccess("traces", 200, outer, ProtobufTraceSerializer);
    assert.deepEqual(info, { rejected: 2, errorMessage: "bad" });
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /rejected 2: bad/);
});

test("inspectPartialSuccess ignores full success, non-2xx, malformed bodies, and oversized bodies", () => {
  const enc = new TextEncoder();
  const warnings = captureWarnings(() => {
    assert.equal(inspectPartialSuccess("traces", 200, enc.encode("{}"), JsonTraceSerializer), undefined);
    assert.equal(
      inspectPartialSuccess(
        "traces",
        200,
        enc.encode(JSON.stringify({ partialSuccess: { rejectedSpans: 0 } })),
        JsonTraceSerializer,
      ),
      undefined,
    );
    assert.equal(
      inspectPartialSuccess(
        "traces",
        500,
        enc.encode('{"partialSuccess":{"rejectedSpans":1}}'),
        JsonTraceSerializer,
      ),
      undefined,
    );
    assert.equal(
      inspectPartialSuccess("traces", 200, enc.encode("not json"), JsonTraceSerializer),
      undefined,
    );
    assert.equal(
      inspectPartialSuccess("traces", 200, enc.encode("{}"), {
        deserializeResponse: () => {
          throw new Error("boom");
        },
      }),
      undefined,
    );
    assert.equal(inspectPartialSuccess("traces", 200, undefined, JsonTraceSerializer), undefined);
    assert.equal(inspectPartialSuccess("traces", 200, new Uint8Array(0), JsonTraceSerializer), undefined);
  });
  assert.deepEqual(
    warnings.filter((w) => w.startsWith("o11y:")),
    [],
  );

  const overWarnings = captureWarnings(() => {
    assert.equal(
      inspectPartialSuccess("traces", 200, new Uint8Array(64), JsonTraceSerializer, 32),
      undefined,
    );
  });
  assert.equal(overWarnings.length, 1);
  assert.match(overWarnings[0] ?? "", /exceeded 32 bytes/);
});

test("readBoundedResponseBytes returns body within bound and cancels oversized streams", async () => {
  const ok = await readBoundedResponseBytes(new Response("hello"), 16);
  assert.equal(new TextDecoder().decode(ok), "hello");

  assert.equal(await readBoundedResponseBytes(new Response(null, { status: 204 }), 16), undefined);

  let cancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(10));
    },
    cancel() {
      cancelled = true;
    },
  });
  const over = await readBoundedResponseBytes(new Response(bigStream), 15);
  assert.equal(over, undefined);
  assert.equal(cancelled, true);

  // Bare React Native Response may have body: undefined (no ReadableStream).
  assert.equal(await readBoundedResponseBytes({ body: undefined } as unknown as Response, 16), undefined);

  // Already-locked ReadableStream returns undefined without throwing.
  const locked = new Response("locked");
  const holder = locked.body?.getReader();
  try {
    assert.equal(await readBoundedResponseBytes(locked, 16), undefined);
  } finally {
    holder?.releaseLock();
  }
});
