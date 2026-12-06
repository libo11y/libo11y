/**
 * Invocation-isolated batching LogRecordProcessor for workerd.
 *
 * Unlike BatchLogRecordProcessor wrapped in CoalescingLogRecordProcessor, each forceFlush()
 * synchronously drains buffered records and exports them inside the calling invocation's own
 * IoContext without sharing promises or arming cross-invocation timers.
 */
import { context } from "@opentelemetry/api";
import { ExportResultCode, suppressTracing } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  LogRecordProcessor,
  ReadableLogRecord,
  ReadWriteLogRecord,
} from "@opentelemetry/sdk-logs";

/** Symbol hook checked by @libo11y/core's telemetry builder for custom platform log processors. */
export const LOG_PROCESSOR_SYMBOL: symbol = Symbol.for("libo11y.logProcessor");

/** Options for {@link IsolatedBatchLogRecordProcessor}. */
export interface IsolatedBatchLogRecordProcessorOptions {
  readonly exporter: LogRecordExporter;
  readonly maxQueueSize?: number;
  readonly maxExportBatchSize?: number;
  readonly exportTimeoutMillis?: number;
}

/** Batching LogRecordProcessor whose flushes are strictly isolated to the calling invocation. */
export class IsolatedBatchLogRecordProcessor implements LogRecordProcessor {
  private readonly exporter: LogRecordExporter;
  private readonly maxQueueSize: number;
  private readonly maxExportBatchSize: number;
  private readonly exportTimeoutMillis: number;
  private buffer: ReadableLogRecord[] = [];
  private shutdownOnce: Promise<void> | undefined;

  constructor(options: IsolatedBatchLogRecordProcessorOptions) {
    this.exporter = options.exporter;
    this.maxQueueSize = options.maxQueueSize ?? 2048;
    this.maxExportBatchSize = Math.min(options.maxExportBatchSize ?? 512, this.maxQueueSize);
    this.exportTimeoutMillis = options.exportTimeoutMillis ?? 5000;
  }

  onEmit(logRecord: ReadWriteLogRecord): void {
    if (this.shutdownOnce !== undefined || this.buffer.length >= this.maxQueueSize) return;
    this.buffer.push(logRecord);
  }

  forceFlush(): Promise<void> {
    if (this.shutdownOnce !== undefined || this.buffer.length === 0) return Promise.resolve();
    const drained = this.buffer;
    this.buffer = [];
    const promises: Promise<void>[] = [];
    for (let i = 0; i < drained.length; i += this.maxExportBatchSize) {
      promises.push(this.exportBatch(drained.slice(i, i + this.maxExportBatchSize)));
    }
    return Promise.all(promises).then(() => undefined);
  }

  shutdown(): Promise<void> {
    if (this.shutdownOnce !== undefined) return this.shutdownOnce;
    this.shutdownOnce = (async () => {
      const drained = this.buffer;
      this.buffer = [];
      if (drained.length > 0) {
        try {
          const promises: Promise<void>[] = [];
          for (let i = 0; i < drained.length; i += this.maxExportBatchSize) {
            promises.push(this.exportBatch(drained.slice(i, i + this.maxExportBatchSize)));
          }
          await Promise.all(promises);
        } catch {
          // ExportWatch has already recorded the failure for the shutdown report.
        }
      }
      await this.exporter.shutdown();
    })();
    return this.shutdownOnce;
  }

  private exportBatch(batch: ReadableLogRecord[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timeout"));
      }, this.exportTimeoutMillis);
      context.with(suppressTracing(context.active()), () => {
        try {
          this.exporter.export(batch, (result) => {
            clearTimeout(timer);
            if (result.code === ExportResultCode.SUCCESS) resolve();
            else
              reject(result.error ?? new Error("IsolatedBatchLogRecordProcessor: log record export failed"));
          });
        } catch (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }
}
