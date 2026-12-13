import { formatDialect, postgresql, sqlite } from "sql-formatter";
import { createDbMonitor, type DbOperation } from "../core/monitor.js";
import type { CompiledSql, SqlCompilable } from "../sql/utils.js";
import { wrapPgDriver, wrapSqliteDriver } from "./drivers.js";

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
  logger = logQuery,
}: QueryDebugOptions = {}) {
  function reporter(dialect: QueryDialect) {
    return (event: DbOperation) => {
      const slow = event.durationMs >= slowThresholdMs;
      if (!slow && !logAll && event.status === "ok") return;
      const { name, ...operation } = event;
      return logger({
        ...operation,
        dialect,
        slow,
        sql: format ? formatSql(name, dialect) : name,
      });
    };
  }

  const pg = createDbMonitor({ slowThresholdMs, onOperation: reporter("postgresql") });
  const onSqlite = reporter("sqlite");
  const sqliteMonitor = createDbMonitor({ slowThresholdMs, onOperation: onSqlite });
  // Successful preparation is separate from execution, especially for reused statements.
  const prepare = createDbMonitor({ onError: onSqlite });
  return {
    wrapPg<T extends { unsafe(sql: string): PromiseLike<unknown> }>(client: T) {
      return wrapPgDriver(client, pg.measure);
    },
    wrapSqlite<T extends { prepare(sql: string): object }>(client: T) {
      return wrapSqliteDriver(client, sqliteMonitor.measure, prepare.measure);
    },
  };
}
