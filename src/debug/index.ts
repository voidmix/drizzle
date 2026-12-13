import { formatDialect, postgresql, sqlite } from "sql-formatter";
import { normalizeDbError } from "../core/errors.js";
import type { DbOperation } from "../core/monitor.js";
import type { CompiledSql, SqlCompilable } from "../sql/utils.js";
import { wrapPgDriver, wrapSqliteDriver, type Report } from "./drivers.js";
import { createLogFormatter } from "./format.js";

export type QueryDialect = "postgresql" | "sqlite";

export interface QueryEvent extends Omit<DbOperation, "name"> {
  dialect: QueryDialect;
  sql: string;
  slow: boolean;
}

export interface QueryDebugOptions {
  /** Log successful queries at or above this duration. Defaults to 200 ms. */
  slowThresholdMs?: number;
  /** Also log fast successful queries. Defaults to false. */
  logAll?: boolean;
  /** Pretty-print statements selected for logging. Defaults to true. */
  format?: boolean;
  /** Fraction of fast successes to log with logAll. Slow queries and errors always pass. */
  sampleRate?: number;
  /** LRU capacity per dialect. Defaults to 128. Set to zero to disable caching. */
  formatCacheSize?: number;
  /** Longer statements are logged unchanged and bypass the cache. Defaults to 4096. */
  maxFormatLength?: number;
  /** Receives statement text and timing, without bound values or raw errors. */
  logger?: (event: QueryEvent) => void;
}

/** Format a statement for display only. Keep its placeholders intact. */
export function formatSql(
  input: string | CompiledSql | SqlCompilable,
  dialect: QueryDialect,
): string {
  const sql = typeof input === "string" ? input : "toSQL" in input ? input.toSQL().sql : input.sql;
  try {
    return formatDialect(sql, {
      dialect: dialect === "postgresql" ? postgresql : sqlite,
      keywordCase: "upper",
    });
  } catch {
    // Unsupported syntax should still be visible in diagnostics.
    return sql;
  }
}

function logQuery(event: QueryEvent) {
  const label = event.status === "error" ? "error" : event.slow ? "slow" : "query";
  const message = `[${event.dialect}] ${label} ${event.durationMs.toFixed(2)} ms\n${event.sql}`;
  // oxlint-disable-next-line no-console -- default sink for explicitly enabled debugging
  if (label === "query") console.debug(message);
  // oxlint-disable-next-line no-console
  else console.warn(message);
}

/** Pass the result to either managed client's debug option at construction time. */
export function createQueryDebugger({
  slowThresholdMs = 200,
  logAll = false,
  format = true,
  sampleRate = 1,
  formatCacheSize = 128,
  maxFormatLength = 4096,
  logger = logQuery,
}: QueryDebugOptions = {}) {
  if (!Number.isFinite(slowThresholdMs) || slowThresholdMs < 0)
    throw new RangeError("Invalid slowThresholdMs");
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1)
    throw new RangeError("Invalid sampleRate");
  if (!Number.isSafeInteger(formatCacheSize) || formatCacheSize < 0)
    throw new RangeError("Invalid formatCacheSize");
  if (!Number.isSafeInteger(maxFormatLength) || maxFormatLength < 0)
    throw new RangeError("Invalid maxFormatLength");

  function reporter(dialect: QueryDialect): Report {
    const display = format
      ? createLogFormatter((sql) => formatSql(sql, dialect), formatCacheSize, maxFormatLength)
      : undefined;
    return (sql, start, status, error) => {
      const durationMs = performance.now() - start;
      const slow = durationMs >= slowThresholdMs;
      // Skip allocations, formatting and random sampling on the default fast path.
      if (status === "ok" && !slow) {
        if (!logAll || sampleRate === 0) return;
        if (sampleRate < 1 && Math.random() >= sampleRate) return;
      }
      try {
        const event: QueryEvent = {
          dialect,
          durationMs,
          status,
          slow,
          sql: display ? display(sql) : sql,
        };
        if (status === "error") event.code = normalizeDbError(error).code;
        const outcome: unknown = logger(event);
        if (outcome instanceof Promise) void outcome.catch(() => {});
      } catch {
        // Diagnostics must never change a query result or mask a driver exception.
      }
    };
  }

  const pg = reporter("postgresql");
  const sqliteReport = reporter("sqlite");
  return {
    wrapPg<T extends { unsafe(sql: string): PromiseLike<unknown> }>(client: T) {
      return wrapPgDriver(client, pg);
    },
    wrapSqlite<T extends { prepare(sql: string): object }>(client: T) {
      return wrapSqliteDriver(client, sqliteReport);
    },
  };
}
