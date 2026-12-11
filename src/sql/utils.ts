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

const SAFE_SQL_TYPE_RE = /^[a-zA-Z_][a-zA-Z0-9_\s(),[\]]*$/;

export function assertSafeSqlType(typeName: string): string {
  const trimmed = typeName.trim();
  if (!trimmed || !SAFE_SQL_TYPE_RE.test(trimmed)) {
    throw new Error(`Invalid SQL cast type: "${typeName}"`);
  }
  return trimmed;
}

/**
 * Splits an array into evenly-sized chunks for safe batch database operations.
 */
export function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const size = Math.max(1, Math.floor(chunkSize));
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
  const safeCols = Math.max(1, Math.floor(columnCount));
  return Math.max(1, Math.floor(maxBindParams / safeCols));
}
