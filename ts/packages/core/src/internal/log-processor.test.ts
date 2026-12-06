import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOT_CONTEXT } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import type { LogRecordExporter, LogRecordProcessor, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { createTelemetryWith } from "../telemetry.ts";
import { createTestPlatform } from "../testing.ts";
import { getLogProcessorFactory, LOG_PROCESSOR_SYMBOL, setLogProcessorFactory } from "./log-processor.ts";

test("LOG_PROCESSOR_SYMBOL attaches non-enumerably and replaces the default batch log processor", async () => {
  assert.equal(LOG_PROCESSOR_SYMBOL, Symbol.for("libo11y.logProcessor"));
  const exported: ReadableLogRecord[] = [];
  const logExporter: LogRecordExporter = {
    export(logs, cb) {
      exported.push(...logs);
      cb({ code: ExportResultCode.SUCCESS });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };

  let factoryCalls = 0;
  let flushCalls = 0;
  let shutdownCalls = 0;
  const platform = createTestPlatform({
    contextManager: () => ({
      active: () => ROOT_CONTEXT,
      with: (_ctx, fn, thisArg, ...args) => fn.apply(thisArg, args),
      bind: (_ctx, target) => target,
      enable() {
        return this;
      },
      disable() {
        return this;
      },
    }),
    buildExporters: () => ({ logExporter }),
  });
  assert.equal(getLogProcessorFactory(platform), undefined);

  setLogProcessorFactory(platform, (watchedExporter, batch) => {
    factoryCalls++;
    assert.ok(batch.maxExportBatchSize > 0);
    const buffer: ReadableLogRecord[] = [];
    const custom: LogRecordProcessor = {
      onEmit(record) {
        buffer.push(record);
      },
      async forceFlush() {
        flushCalls++;
        const drained = buffer.splice(0);
        if (drained.length === 0) return;
        await new Promise<void>((resolve, reject) => {
          watchedExporter.export(drained, (r) =>
            r.code === ExportResultCode.SUCCESS ? resolve() : reject(r.error ?? new Error("fail")),
          );
        });
      },
      async shutdown() {
        shutdownCalls++;
        await custom.forceFlush();
        await watchedExporter.shutdown();
      },
    };
    return custom;
  });

  assert.equal(Object.getOwnPropertyDescriptor(platform, LOG_PROCESSOR_SYMBOL)?.enumerable, false);
  assert.equal(typeof getLogProcessorFactory(platform), "function");

  const telemetry = await createTelemetryWith(
    { serviceName: "hook-test", environment: "test", console: false, hermetic: true, logExporter },
    platform,
  );
  try {
    assert.equal(factoryCalls, 1, "platform LOG_PROCESSOR_SYMBOL factory was invoked");
    telemetry.logger.info("through-custom");
    const report = await telemetry.forceFlush();
    assert.equal(report.ok, true);
    assert.equal(flushCalls, 1);
    assert.deepEqual(
      exported.map((r) => r.body),
      ["through-custom"],
    );
  } finally {
    await telemetry.shutdown();
    assert.equal(shutdownCalls, 1);
  }
});
