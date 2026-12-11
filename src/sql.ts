import {
  and,
  getTableColumns,
  or,
  sql,
  type Column,
  type SQL,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";

export type TableColumnsMap<TTable extends Table> = TTable["_"]["columns"];

/**
 * Returns a column selection object omitting the specified keys (e.g. `passwordHash`).
 * Useful directly inside `db.select(omitColumns(users, ["passwordHash"])).from(users)`.
 */
export function omitColumns<
  TTable extends Table,
  const TKeys extends readonly (keyof TableColumnsMap<TTable>)[],
>(table: TTable, keys: TKeys): Omit<TableColumnsMap<TTable>, TKeys[number]> {
  const excluded = new Set<PropertyKey>(keys);
  const columns = getTableColumns(table) as Record<string, Column>;
  const result: Record<string, Column> = {};
  for (const [key, col] of Object.entries(columns)) {
    if (!excluded.has(key)) {
      result[key] = col;
    }
  }
  return result as Omit<TableColumnsMap<TTable>, TKeys[number]>;
}

/**
 * Returns a column selection object keeping only the specified keys.
 */
export function pickColumns<
  TTable extends Table,
  const TKeys extends readonly (keyof TableColumnsMap<TTable>)[],
>(table: TTable, keys: TKeys): Pick<TableColumnsMap<TTable>, TKeys[number]> {
  const columns = getTableColumns(table) as Record<string, Column>;
  const result: Record<string, Column> = {};
  for (const key of keys) {
    const col = columns[key as string];
    if (col) {
      result[key as string] = col;
    }
  }
  return result as Pick<TableColumnsMap<TTable>, TKeys[number]>;
}

/**
 * Generates an `onConflictDoUpdate({ set })` object updating every column except `excludeKeys`
 * using `excluded."<column_name>"`. Works for both PostgreSQL and SQLite.
 */
export function conflictUpdateColumns<
  TTable extends Table,
  const TExclude extends readonly (keyof TableColumnsMap<TTable>)[] = readonly [],
>(
  table: TTable,
  excludeKeys: TExclude = [] as unknown as TExclude,
): Record<Exclude<keyof TableColumnsMap<TTable>, TExclude[number]>, SQL> {
  const excluded = new Set<PropertyKey>(excludeKeys);
  const columns = getTableColumns(table) as Record<string, Column>;
  const set: Record<string, SQL> = {};
  for (const [key, col] of Object.entries(columns)) {
    if (excluded.has(key)) continue;
    const escapedName = col.name.replaceAll('"', '""');
    set[key] = sql.raw(`excluded."${escapedName}"`);
  }
  return set as Record<Exclude<keyof TableColumnsMap<TTable>, TExclude[number]>, SQL>;
}

export interface CaseWhenBranch<TResult> {
  when: SQLWrapper;
  value: SQLWrapper | TResult;
}

/**
 * Builds a typed `CASE WHEN ... THEN ... ELSE ... END` SQL expression.
 */
export function caseWhen<TResult>(
  branches: readonly CaseWhenBranch<TResult>[],
  elseValue: SQLWrapper | TResult,
): SQL<TResult> {
  if (branches.length === 0) {
    return sql<TResult>`${elseValue}`;
  }
  const chunks: SQL[] = [sql`CASE`];
  for (const branch of branches) {
    chunks.push(sql`WHEN ${branch.when} THEN ${branch.value}`);
  }
  chunks.push(sql`ELSE ${elseValue} END`);
  return sql.join(chunks, sql` `) as SQL<TResult>;
}

/**
 * Builds a typed `COALESCE(expr, fallback)` SQL expression.
 */
export function coalesce<T>(expr: SQLWrapper, fallback: SQLWrapper | T): SQL<NonNullable<T>> {
  return sql<NonNullable<T>>`COALESCE(${expr}, ${fallback})`;
}

/**
 * Typed `LOWER(expr)` SQL expression.
 */
export function lower(expr: SQLWrapper): SQL<string> {
  return sql<string>`LOWER(${expr})`;
}

/**
 * Typed `UPPER(expr)` SQL expression.
 */
export function upper(expr: SQLWrapper): SQL<string> {
  return sql<string>`UPPER(${expr})`;
}

/**
 * Combines defined SQL conditions with `AND`, ignoring `undefined`, `null`, and `false`.
 */
export function whereAll(
  ...conditions: readonly (SQL | undefined | null | false)[]
): SQL | undefined {
  const filtered = conditions.filter((c): c is SQL => Boolean(c));
  if (filtered.length === 0) return undefined;
  return filtered.length === 1 ? filtered[0] : and(...filtered);
}

/**
 * Combines defined SQL conditions with `OR`, ignoring `undefined`, `null`, and `false`.
 */
export function whereAny(
  ...conditions: readonly (SQL | undefined | null | false)[]
): SQL | undefined {
  const filtered = conditions.filter((c): c is SQL => Boolean(c));
  if (filtered.length === 0) return undefined;
  return filtered.length === 1 ? filtered[0] : or(...filtered);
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
