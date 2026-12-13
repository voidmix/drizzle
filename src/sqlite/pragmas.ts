import type { AnyRelations } from "drizzle-orm";
import type { CreateSqliteClientOptions } from "./client.js";
const VALID_SYNCHRONOUS_MODES = new Set(["OFF", "NORMAL", "FULL", "EXTRA"]);
export function configurePragmas<T extends AnyRelations>(
  raw: { exec(sql: string): void },
  options: CreateSqliteClientOptions<T>,
  isMemory: boolean,
  readOnly: boolean,
) {
  raw.exec(
    options.foreignKeys === false ? "PRAGMA foreign_keys = OFF;" : "PRAGMA foreign_keys = ON;",
  );
  if (!readOnly) {
    const useWal = !isMemory && (options.wal ?? true);
    if (useWal) raw.exec("PRAGMA journal_mode = WAL;");

    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (typeof busyTimeoutMs !== "number" || !Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`Invalid SQLite busyTimeoutMs: ${String(busyTimeoutMs)}`);
    }
    if (busyTimeoutMs > 0) raw.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)};`);

    const syncMode = options.synchronous ?? (useWal ? "NORMAL" : undefined);
    if (syncMode !== undefined) {
      if (!VALID_SYNCHRONOUS_MODES.has(syncMode)) {
        throw new Error(`Invalid SQLite synchronous PRAGMA mode: "${String(syncMode)}"`);
      }
      raw.exec(`PRAGMA synchronous = ${syncMode};`);
    }

    if (options.tempStoreMemory ?? true) raw.exec("PRAGMA temp_store = MEMORY;");

    if (options.cacheSizeKb !== undefined) {
      if (
        typeof options.cacheSizeKb !== "number" ||
        !Number.isFinite(options.cacheSizeKb) ||
        options.cacheSizeKb <= 0
      ) {
        throw new Error(`Invalid SQLite cacheSizeKb: ${String(options.cacheSizeKb)}`);
      }
      raw.exec(`PRAGMA cache_size = -${Math.floor(options.cacheSizeKb)};`);
    }
  }
}
