import type { Column, SQL } from "drizzle-orm";

/**
 * Infers the TypeScript value type produced by a Drizzle `Column` or typed `SQL<T>` expression.
 */
export type InferSqlValue<T> =
  T extends SQL<infer TValue>
    ? TValue
    : T extends Column
      ? T["_"]["notNull"] extends true
        ? T["_"]["data"]
        : T["_"]["data"] | null
      : unknown;

export interface CompiledSql {
  sql: string;
  params: unknown[];
}

export interface SqlCompilable {
  toSQL(): CompiledSql;
}

/**
 * Extracts the compiled parameterized SQL string and bound values from any Drizzle query builder.
 */
export function toSql(query: SqlCompilable): CompiledSql {
  return query.toSQL();
}

/**
 * Extracts the driver-native affected row count from Drizzle `UPDATE` / `DELETE` results
 * without requiring a `RETURNING` clause (`node:sqlite` `changes`, `postgres.js` `count`,
 * `PGlite` `affectedRows`, and `node-postgres` `rowCount`).
 */
export function extractAffectedRowCount(result: unknown): number {
  if (result === null || result === undefined) return 0;
  if (typeof result === "object") {
    const obj = result as {
      changes?: unknown;
      rowCount?: unknown;
      affectedRows?: unknown;
      count?: unknown;
    };
    if (typeof obj.changes === "number" || typeof obj.changes === "bigint") {
      return Number(obj.changes);
    }
    if (typeof obj.rowCount === "number") return obj.rowCount;
    if (typeof obj.affectedRows === "number") return obj.affectedRows;
    if (typeof obj.count === "number") return obj.count;
  }
  if (Array.isArray(result)) return result.length;
  return 0;
}

/**
 * Splits an array into evenly-sized chunks for safe batch database operations.
 * Guards against non-finite or non-positive chunk sizes.
 */
export function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const size = Number.isFinite(chunkSize) ? Math.max(1, Math.floor(chunkSize)) : 1;
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Computes a safe row chunk size so `rows * columnCount` stays below the database bind parameter limit.
 */
export function computeSafeBatchSize(columnCount: number, maxBindParams: number): number {
  const safeCols = Number.isFinite(columnCount) ? Math.max(1, Math.floor(columnCount)) : 1;
  const safeMax = Number.isFinite(maxBindParams) ? Math.max(1, Math.floor(maxBindParams)) : 1;
  return Math.max(1, Math.floor(safeMax / safeCols));
}
