import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportResultCode } from "@opentelemetry/core";
import { LoggerProvider, type LogRecordExporter, type ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { IsolatedBatchLogRecordProcessor } from "./log-processor.ts";

test("IsolatedBatchLogRecordProcessor drains concurrently per flush without sharing promises", async () => {
  const seen: ReadableLogRecord[] = [];
  let shutdowns = 0;
  const exporter: LogRecordExporter = {
    export(logs, cb) {
      seen.push(...logs);
      cb({ code: ExportResultCode.SUCCESS });
    },
    forceFlush: async () => {},
    shutdown: async () => {
      shutdowns++;
    },
  };
  const processor = new IsolatedBatchLogRecordProcessor({ exporter, maxExportBatchSize: 2 });
  const provider = new LoggerProvider({ processors: [processor] });
  const logger = provider.getLogger("isolated");

  logger.emit({ body: "one" });
  logger.emit({ body: "two" });
  logger.emit({ body: "three" });
  await processor.forceFlush();
  assert.deepEqual(
    seen.map((r) => r.body),
    ["one", "two", "three"],
  );

  // Empty flush is a no-op; shutdown drains remaining records and ignores later emits.
  await processor.forceFlush();
  logger.emit({ body: "final" });
  await processor.shutdown();
  logger.emit({ body: "after-shutdown" });
  await processor.forceFlush();
  assert.deepEqual(
    seen.map((r) => r.body),
    ["one", "two", "three", "final"],
  );
  assert.equal(shutdowns, 1);
});
