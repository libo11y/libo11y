/**
 * Invocation-isolated batching LogRecordProcessor for workerd.
 *
 * Unlike BatchLogRecordProcessor wrapped in CoalescingLogRecordProcessor, each forceFlush()
 * synchronously drains buffered records and exports them inside the calling invocation's own
 * IoContext without sharing promises or arming cross-invocation timers.
 */
import { clampTimerMillis } from "@libo11y/core/internal";
import { context } from "@opentelemetry/api";
import { ExportResultCode, suppressTracing } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  LogRecordProcessor,
  ReadableLogRecord,
  ReadWriteLogRecord,
} from "@opentelemetry/sdk-logs";

/** Options for {@link IsolatedBatchLogRecordProcessor}. */
export interface IsolatedBatchLogRecordProcessorOptions {
  readonly exporter: LogRecordExporter;
  readonly maxQueueSize?: number;
  readonly maxExportBatchSize?: number;
  readonly exportTimeoutMillis?: number;
}

const DEFAULT_MAX_QUEUE_SIZE = 2048;
const DEFAULT_MAX_EXPORT_BATCH_SIZE = 512;
const DEFAULT_EXPORT_TIMEOUT_MILLIS = 5000;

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
    const rawQueue = options.maxQueueSize;
    this.maxQueueSize =
      typeof rawQueue === "number" && Number.isFinite(rawQueue)
        ? Math.max(0, Math.floor(rawQueue))
        : DEFAULT_MAX_QUEUE_SIZE;
    const rawBatch = options.maxExportBatchSize;
    const parsedBatch =
      typeof rawBatch === "number" && Number.isFinite(rawBatch)
        ? Math.floor(rawBatch)
        : DEFAULT_MAX_EXPORT_BATCH_SIZE;
    this.maxExportBatchSize = Math.max(1, Math.min(parsedBatch, Math.max(1, this.maxQueueSize)));
    const rawTimeout = options.exportTimeoutMillis;
    this.exportTimeoutMillis =
      typeof rawTimeout === "number" && !Number.isNaN(rawTimeout)
        ? clampTimerMillis(rawTimeout)
        : DEFAULT_EXPORT_TIMEOUT_MILLIS;
  }

  onEmit(logRecord: ReadWriteLogRecord): void {
    if (this.shutdownOnce !== undefined || this.buffer.length >= this.maxQueueSize) return;
    this.buffer.push(logRecord);
  }

  async forceFlush(): Promise<void> {
    if (this.shutdownOnce !== undefined) return;
    const deadlineAt = Date.now() + this.exportTimeoutMillis;
    const drained = this.buffer;
    this.buffer = [];
    let firstError: unknown;
    if (drained.length > 0) {
      const promises: Promise<void>[] = [];
      for (let i = 0; i < drained.length; i += this.maxExportBatchSize) {
        promises.push(this.exportBatch(drained.slice(i, i + this.maxExportBatchSize), deadlineAt));
      }
      const settled = await Promise.allSettled(promises);
      for (const res of settled) {
        if (res.status === "rejected" && firstError === undefined) firstError = res.reason;
      }
    }
    try {
      await this.flushExporter(deadlineAt);
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
    if (firstError !== undefined) throw firstError;
  }

  shutdown(): Promise<void> {
    if (this.shutdownOnce !== undefined) return this.shutdownOnce;
    this.shutdownOnce = (async () => {
      const deadlineAt = Date.now() + this.exportTimeoutMillis;
      const drained = this.buffer;
      this.buffer = [];
      if (drained.length > 0) {
        const promises: Promise<void>[] = [];
        for (let i = 0; i < drained.length; i += this.maxExportBatchSize) {
          promises.push(this.exportBatch(drained.slice(i, i + this.maxExportBatchSize), deadlineAt));
        }
        await Promise.allSettled(promises);
      }
      await this.exporter.shutdown();
    })();
    return this.shutdownOnce;
  }

  private flushExporter(deadlineAt: number): Promise<void> {
    const fn = this.exporter.forceFlush;
    if (typeof fn !== "function") return Promise.resolve();
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0 && this.exportTimeoutMillis > 0) {
      return Promise.reject(new Error("Timeout"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Timeout"));
      }, clampTimerMillis(remaining));
      Promise.resolve()
        .then(() => fn.call(this.exporter))
        .then(
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          },
          (err: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
    });
  }

  private exportBatch(batch: ReadableLogRecord[], deadlineAt: number): Promise<void> {
    const remaining = deadlineAt - Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Timeout"));
      }, clampTimerMillis(remaining));
      context.with(suppressTracing(context.active()), () => {
        try {
          this.exporter.export(batch, (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (result.code === ExportResultCode.SUCCESS) resolve();
            else
              reject(result.error ?? new Error("IsolatedBatchLogRecordProcessor: log record export failed"));
          });
        } catch (err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }
}
