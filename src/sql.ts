import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  lt,
  or,
  sql,
  type Column,
  type SQL,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";

export type TableColumnsMap<TTable extends Table> = TTable["_"]["columns"];

export type SortDirection = "asc" | "desc";

export interface KeysetColumnSpec<TKey extends string = string> {
  /** Property key on the returned row object (and cursor payload). */
  key: TKey;
  /** Drizzle column corresponding to `key`. */
  column: Column;
  /** Sort direction for this column. */
  direction: SortDirection;
}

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
 * Resolves the JS property key in `table` for a given Drizzle `Column` reference.
 */
export function resolveTableColumnKey<TTable extends Table>(
  table: TTable,
  column: Column,
): keyof TableColumnsMap<TTable> {
  const columns = getTableColumns(table) as Record<string, Column>;
  for (const [key, col] of Object.entries(columns)) {
    if (col === column || col.name === column.name) {
      return key as keyof TableColumnsMap<TTable>;
    }
  }
  throw new Error(`Column "${column.name}" does not belong to the provided table.`);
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

// --- Universal SQL Expressions (String, Null, Math, Timestamps, Literal, Subquery) ---

export function coalesce<T>(expr: SQLWrapper, fallback: SQLWrapper | T): SQL<NonNullable<T>> {
  return sql<NonNullable<T>>`COALESCE(${expr}, ${fallback})`;
}

export function nullif<T>(a: SQLWrapper, b: SQLWrapper | T): SQL<T | null> {
  return sql<T | null>`NULLIF(${a}, ${b})`;
}

export function lower(expr: SQLWrapper): SQL<string> {
  return sql<string>`LOWER(${expr})`;
}

export function upper(expr: SQLWrapper): SQL<string> {
  return sql<string>`UPPER(${expr})`;
}

export function trim(expr: SQLWrapper): SQL<string> {
  return sql<string>`TRIM(${expr})`;
}

export function length(expr: SQLWrapper): SQL<number> {
  return sql<number>`LENGTH(${expr})`.mapWith(Number);
}

export function substring(
  expr: SQLWrapper,
  start: SQLWrapper | number,
  len?: SQLWrapper | number,
): SQL<string> {
  if (len !== undefined) {
    return sql<string>`SUBSTR(${expr}, ${start}, ${len})`;
  }
  return sql<string>`SUBSTR(${expr}, ${start})`;
}

export function concatWithSeparator(
  separator: SQLWrapper | string,
  ...exprs: readonly (SQLWrapper | string)[]
): SQL<string> {
  if (exprs.length === 0) {
    return sql<string>`''`;
  }
  const sep = typeof separator === "string" ? sql`CAST(${separator} AS text)` : sql`${separator}`;
  const parts = exprs.map((e) => (typeof e === "string" ? sql`CAST(${e} AS text)` : sql`${e}`));
  return sql<string>`CONCAT_WS(${sep}, ${sql.join(parts, sql`, `)})`;
}

export function abs(expr: SQLWrapper): SQL<number> {
  return sql<number>`ABS(${expr})`.mapWith(Number);
}

export function ceil(expr: SQLWrapper): SQL<number> {
  return sql<number>`CEIL(${expr})`.mapWith(Number);
}

export function floor(expr: SQLWrapper): SQL<number> {
  return sql<number>`FLOOR(${expr})`.mapWith(Number);
}

export function round(expr: SQLWrapper, digits?: number): SQL<number> {
  if (digits !== undefined) {
    return sql<number>`ROUND(${expr}, ${digits})`.mapWith(Number);
  }
  return sql<number>`ROUND(${expr})`.mapWith(Number);
}

export function mod(a: SQLWrapper, b: SQLWrapper | number): SQL<number> {
  return sql<number>`MOD(${a}, ${b})`.mapWith(Number);
}

export function power(base: SQLWrapper, exponent: SQLWrapper | number): SQL<number> {
  return sql<number>`POWER(${base}, ${exponent})`.mapWith(Number);
}

export function sqrt(expr: SQLWrapper): SQL<number> {
  return sql<number>`SQRT(${expr})`.mapWith(Number);
}

export function currentTimestamp(): SQL<Date> {
  return sql<Date>`CURRENT_TIMESTAMP`;
}

export function currentDate(): SQL<string> {
  return sql<string>`CURRENT_DATE`;
}

export function currentTime(): SQL<string> {
  return sql<string>`CURRENT_TIME`;
}

export function literal<T>(value: T): SQL<T> {
  return sql<T>`${value}`;
}

/**
 * Wraps a scalar or expression subquery in parentheses: `(<subquery>)`.
 */
export function nest<T = unknown>(subquery: SQLWrapper): SQL<T> {
  return sql<T>`(${subquery})`;
}

// --- Condition Combinators ---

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

// --- Multi-Column Lexicographic Keyset Cursor Builder ---

function coerceCursorValueForColumn(column: Column, value: unknown): unknown {
  const dt = column.dataType as string;
  if ((dt === "object date" || dt === "date") && typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return value;
}

/**
 * Turns an ordered list of keyset sort columns and the previous page's last-row cursor values
 * into lexicographic SQL `where` + `orderBy` clauses.
 *
 * Example: `[{ key: "createdAt", column: t.createdAt, direction: "desc" }, { key: "id", column: t.id, direction: "asc" }]`
 * produces: `(created_at < $1) OR (created_at = $1 AND id > $2)`.
 */
export function buildKeysetCursor(
  specs: readonly KeysetColumnSpec[],
  cursorValues?: Readonly<Record<string, unknown>> | null,
): { where: SQL | undefined; orderBy: SQL[] } {
  if (specs.length === 0) {
    throw new Error("buildKeysetCursor requires at least one sort column.");
  }

  const orderBy = specs.map((spec) =>
    spec.direction === "desc" ? desc(spec.column) : asc(spec.column),
  );

  if (!cursorValues) {
    return { where: undefined, orderBy };
  }

  for (const spec of specs) {
    if (!(spec.key in cursorValues) || cursorValues[spec.key] === undefined) {
      return { where: undefined, orderBy };
    }
  }

  const branches: SQL[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const current = specs[i]!;
    const currentVal = coerceCursorValueForColumn(current.column, cursorValues[current.key]);
    const cmp =
      current.direction === "desc"
        ? lt(current.column, currentVal)
        : gt(current.column, currentVal);

    if (i === 0) {
      branches.push(cmp);
    } else {
      const prefix: SQL[] = [];
      for (let j = 0; j < i; j += 1) {
        const prev = specs[j]!;
        const prevVal = coerceCursorValueForColumn(prev.column, cursorValues[prev.key]);
        prefix.push(eq(prev.column, prevVal));
      }
      const combined = and(...prefix, cmp);
      if (combined) branches.push(combined);
    }
  }

  return {
    where: branches.length === 1 ? branches[0] : or(...branches),
    orderBy,
  };
}

/**
 * Extracts a JSON-serializable keyset cursor payload from a fetched row.
 */
export function extractKeysetCursor(
  row: Record<string, unknown>,
  specs: readonly KeysetColumnSpec[],
): Record<string, string | number | boolean | null> {
  const payload: Record<string, string | number | boolean | null> = {};
  for (const spec of specs) {
    const raw = row[spec.key];
    if (raw instanceof Date) {
      payload[spec.key] = raw.toISOString();
    } else if (
      typeof raw === "string" ||
      typeof raw === "number" ||
      typeof raw === "boolean" ||
      raw === null
    ) {
      payload[spec.key] = raw;
    } else {
      payload[spec.key] = raw === undefined ? null : String(raw);
    }
  }
  return payload;
}

// --- Batch & Type Safety Utilities ---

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
