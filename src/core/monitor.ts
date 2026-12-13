import { normalizeDbError, type DbErrorCode } from "./errors.js";

export interface DbOperation {
  name: string;
  durationMs: number;
  status: "ok" | "error";
  code?: DbErrorCode;
}
export interface MonitorOptions {
  onOperation?: (event: DbOperation) => void;
  onSlowOperation?: (event: DbOperation) => void;
  onError?: (event: DbOperation) => void;
  slowThresholdMs?: number;
}

/** Explicit boundaries for measuring queries, transactions and other work. Never logs SQL parameters. */
export function createDbMonitor(options: MonitorOptions) {
  const threshold = options.slowThresholdMs ?? 200;
  if (!Number.isFinite(threshold) || threshold < 0) throw new RangeError("Invalid slowThresholdMs");
  function report(event: DbOperation) {
    const handlers = [
      options.onOperation,
      event.status === "error" && options.onError,
      event.durationMs >= threshold && options.onSlowOperation,
    ];
    for (const fn of handlers) {
      if (!fn) continue;
      // A telemetry failure must not turn a committed write into a retry.
      try {
        const outcome: unknown = fn({ ...event });
        if (outcome instanceof Promise) void outcome.catch(() => {});
      } catch {
        continue;
      }
    }
  }
  function measure<T>(name: string, run: () => PromiseLike<T>): Promise<T>;
  function measure<T>(name: string, run: () => T): T;
  function measure<T>(name: string, run: () => T | PromiseLike<T>): T | Promise<T> {
    const start = performance.now();
    const ok = (result: T) => {
      report({ name, durationMs: performance.now() - start, status: "ok" });
      return result;
    };
    const failed = (error: unknown): never => {
      report({
        name,
        durationMs: performance.now() - start,
        status: "error",
        code: normalizeDbError(error).code,
      });
      throw error;
    };
    try {
      const value = run();
      if (value && typeof (value as PromiseLike<T>).then === "function")
        return Promise.resolve(value).then(ok, failed);
      return ok(value as T);
    } catch (error) {
      return failed(error);
    }
  }
  return { measure };
}
