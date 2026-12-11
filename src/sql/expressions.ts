import { and, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";

export interface CaseWhenBranch<TResult> {
  when: SQLWrapper;
  value: SQLWrapper | TResult;
}

function combineConditions(
  conditions: readonly (SQL | undefined | null | false)[],
  combinator: (...items: SQL[]) => SQL | undefined,
): SQL | undefined {
  const filtered = conditions.filter((c): c is SQL => Boolean(c));
  if (filtered.length === 0) return undefined;
  return filtered.length === 1 ? filtered[0] : combinator(...filtered);
}

/**
 * Combines defined SQL conditions with `AND`, ignoring `undefined`, `null`, and `false`.
 */
export function whereAll(
  ...conditions: readonly (SQL | undefined | null | false)[]
): SQL | undefined {
  return combineConditions(conditions, and);
}

/**
 * Combines defined SQL conditions with `OR`, ignoring `undefined`, `null`, and `false`.
 */
export function whereAny(
  ...conditions: readonly (SQL | undefined | null | false)[]
): SQL | undefined {
  return combineConditions(conditions, or);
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

/**
 * Escapes `%`, `_`, and the escape character itself for safe literal `LIKE` / `ILIKE` matching.
 */
export function escapeLikePattern(input: string, escapeChar = "\\"): string {
  return input
    .replaceAll(escapeChar, `${escapeChar}${escapeChar}`)
    .replaceAll("%", `${escapeChar}%`)
    .replaceAll("_", `${escapeChar}_`);
}

function buildLike(
  column: SQLWrapper,
  value: string,
  mode: "contains" | "startsWith" | "endsWith",
): SQL {
  const escaped = escapeLikePattern(value);
  const pattern =
    mode === "contains" ? `%${escaped}%` : mode === "startsWith" ? `${escaped}%` : `%${escaped}`;
  return sql`${column} LIKE ${pattern} ESCAPE '\\'`;
}

/**
 * Safe case-sensitive substring filter (`column LIKE '%escaped%' ESCAPE '\'`).
 */
export function contains(column: SQLWrapper, value: string): SQL {
  return buildLike(column, value, "contains");
}

/**
 * Safe case-sensitive prefix filter (`column LIKE 'escaped%' ESCAPE '\'`).
 */
export function startsWith(column: SQLWrapper, value: string): SQL {
  return buildLike(column, value, "startsWith");
}

/**
 * Safe case-sensitive suffix filter (`column LIKE '%escaped' ESCAPE '\'`).
 */
export function endsWith(column: SQLWrapper, value: string): SQL {
  return buildLike(column, value, "endsWith");
}

/**
 * Atomic SQL increment expression (`column + by`), useful inside `.update().set({ views: increment(t.views) })`.
 */
export function increment(column: SQLWrapper, by = 1): SQL<number> {
  return sql<number>`${column} + ${by}`;
}

/**
 * Atomic SQL decrement expression (`column - by`), useful inside `.update().set({ stock: decrement(t.stock) })`.
 */
export function decrement(column: SQLWrapper, by = 1): SQL<number> {
  return sql<number>`${column} - ${by}`;
}
