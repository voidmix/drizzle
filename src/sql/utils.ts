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

const SAFE_SQL_TYPE_RE =
  /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?(?:\s+[a-zA-Z_][a-zA-Z0-9_]*){0,4}(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])*$/;

const FORBIDDEN_TYPE_KEYWORDS = new Set([
  "select",
  "union",
  "from",
  "where",
  "or",
  "and",
  "drop",
  "alter",
  "insert",
  "update",
  "delete",
  "exec",
  "execute",
  "create",
  "grant",
  "revoke",
  "into",
  "join",
  "having",
  "limit",
  "offset",
  "returning",
  "case",
  "when",
  "then",
  "else",
  "end",
]);

/**
 * Validates that a SQL type name (for `CAST(expr AS <type>)`) contains strictly safe SQL type syntax
 * (e.g. `text`, `varchar(255)`, `numeric(10, 2)`, `timestamp without time zone`, `text[]`, `public.my_enum`)
 * and rejects SQL injection fragments or clause keywords.
 */
export function assertSafeSqlType(typeName: string): string {
  const trimmed = typeName.trim();
  if (!trimmed || !SAFE_SQL_TYPE_RE.test(trimmed)) {
    throw new Error(`Invalid SQL cast type: "${typeName}"`);
  }
  const baseWords = trimmed
    .replace(/\([^)]*\)/g, "")
    .replace(/\[\]/g, "")
    .split(/[\s.]+/)
    .filter(Boolean);
  for (const word of baseWords) {
    if (FORBIDDEN_TYPE_KEYWORDS.has(word.toLowerCase())) {
      throw new Error(`Invalid SQL cast type keyword "${word}" in "${typeName}"`);
    }
  }
  return trimmed;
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
