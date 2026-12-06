import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportResultCode } from "@opentelemetry/core";
import { LoggerProvider, type LogRecordExporter, type ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { IsolatedBatchLogRecordProcessor } from "./log-processor.ts";

test("IsolatedBatchLogRecordProcessor drains concurrently, calls exporter.forceFlush(), and shuts down cleanly", async () => {
  const batches: ReadableLogRecord[][] = [];
  let forceFlushes = 0;
  let shutdowns = 0;
  const exporter: LogRecordExporter = {
    export(logs, cb) {
      batches.push([...logs]);
      cb({ code: ExportResultCode.SUCCESS });
    },
    forceFlush: async () => {
      forceFlushes++;
    },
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
    batches.map((b) => b.map((r) => r.body)),
    [["one", "two"], ["three"]],
  );
  assert.equal(forceFlushes, 1);

  // Empty flush still calls exporter.forceFlush().
  await processor.forceFlush();
  assert.equal(forceFlushes, 2);

  // Shutdown drains remaining records and ignores later emits and flushes.
  logger.emit({ body: "final" });
  await processor.shutdown();
  await processor.shutdown();
  logger.emit({ body: "after-shutdown" });
  await processor.forceFlush();
  assert.deepEqual(
    batches.flatMap((b) => b.map((r) => r.body)),
    ["one", "two", "three", "final"],
  );
  assert.equal(shutdowns, 1);
  assert.equal(forceFlushes, 2);
});

test("maxExportBatchSize: 0 or negative is clamped to >= 1 and never infinite-loops", async () => {
  const seen: ReadableLogRecord[] = [];
  const exporter: LogRecordExporter = {
    export(logs, cb) {
      seen.push(...logs);
      cb({ code: ExportResultCode.SUCCESS });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const processor = new IsolatedBatchLogRecordProcessor({ exporter, maxExportBatchSize: 0 });
  const provider = new LoggerProvider({ processors: [processor] });
  const logger = provider.getLogger("zero-batch");

  logger.emit({ body: "a" });
  logger.emit({ body: "b" });
  await processor.forceFlush();
  assert.deepEqual(
    seen.map((r) => r.body),
    ["a", "b"],
  );
  await processor.shutdown();
});

test("maxQueueSize drops excess records and exportTimeoutMillis > 2^31 - 1 does not overflow to 1 ms", async () => {
  const seen: ReadableLogRecord[] = [];
  const exporter: LogRecordExporter = {
    export(logs, cb) {
      // Delay slightly (15 ms): if timeout had overflowed 32-bit int to 1 ms, this would fail with Timeout!
      setTimeout(() => {
        seen.push(...logs);
        cb({ code: ExportResultCode.SUCCESS });
      }, 15);
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const processor = new IsolatedBatchLogRecordProcessor({
    exporter,
    maxQueueSize: 2,
    exportTimeoutMillis: 2 ** 32,
  });
  const provider = new LoggerProvider({ processors: [processor] });
  const logger = provider.getLogger("clamped");

  logger.emit({ body: "1" });
  logger.emit({ body: "2" });
  logger.emit({ body: "3-dropped" });
  await processor.forceFlush();
  assert.deepEqual(
    seen.map((r) => r.body),
    ["1", "2"],
  );
  await processor.shutdown();
});

test("forceFlush rejects on export failure, export timeout, and hanging exporter.forceFlush()", async () => {
  const failing: LogRecordExporter = {
    export(_logs, cb) {
      cb({ code: ExportResultCode.FAILED, error: new Error("collector 503") });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const failProc = new IsolatedBatchLogRecordProcessor({ exporter: failing });
  const failProvider = new LoggerProvider({ processors: [failProc] });
  failProvider.getLogger("f").emit({ body: "x" });
  await assert.rejects(() => failProc.forceFlush(), /collector 503/);
  await failProc.shutdown();

  const hangingExport: LogRecordExporter = {
    export() {
      // Never calls callback.
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const hangProc = new IsolatedBatchLogRecordProcessor({ exporter: hangingExport, exportTimeoutMillis: 20 });
  const hangProvider = new LoggerProvider({ processors: [hangProc] });
  hangProvider.getLogger("h").emit({ body: "y" });
  await assert.rejects(() => hangProc.forceFlush(), /Timeout/);
  await hangProc.shutdown();

  const hangingFlush: LogRecordExporter = {
    export(_logs, cb) {
      cb({ code: ExportResultCode.SUCCESS });
    },
    forceFlush: () => new Promise<void>(() => {}),
    shutdown: async () => {},
  };
  const flushHangProc = new IsolatedBatchLogRecordProcessor({
    exporter: hangingFlush,
    exportTimeoutMillis: 20,
  });
  await assert.rejects(() => flushHangProc.forceFlush(), /Timeout/);
  await flushHangProc.shutdown();
});

test("forceFlush waits for all sibling batches to settle before rejecting when batch 1 fails fast", async () => {
  let batchNum = 0;
  let batch2Finished = false;
  let exporterFlushed = false;
  const exporter: LogRecordExporter = {
    export(_logs, cb) {
      batchNum++;
      if (batchNum === 1) {
        // Batch 1 fails immediately (e.g. HTTP 400).
        cb({ code: ExportResultCode.FAILED, error: new Error("HTTP 400") });
        return;
      }
      // Batch 2 completes asynchronously.
      setTimeout(() => {
        batch2Finished = true;
        cb({ code: ExportResultCode.SUCCESS });
      }, 20);
    },
    forceFlush: async () => {
      exporterFlushed = true;
    },
    shutdown: async () => {},
  };
  const processor = new IsolatedBatchLogRecordProcessor({ exporter, maxExportBatchSize: 1 });
  const provider = new LoggerProvider({ processors: [processor] });
  const logger = provider.getLogger("multi");

  logger.emit({ body: "first" });
  logger.emit({ body: "second" });
  await assert.rejects(() => processor.forceFlush(), /HTTP 400/);
  assert.equal(batch2Finished, true, "sibling batch 2 must complete before forceFlush rejects");
  assert.equal(exporterFlushed, true, "exporter.forceFlush() still runs after sibling batches settle");
  await processor.shutdown();
});
