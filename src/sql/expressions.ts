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
  if (branches.length === 0) return sql<TResult>`${elseValue}`;
  const chunks: SQL[] = [sql`CASE`];
  for (const branch of branches) {
    chunks.push(sql`WHEN ${branch.when} THEN ${branch.value}`);
  }
  chunks.push(sql`ELSE ${elseValue} END`);
  return sql.join(chunks, sql` `) as SQL<TResult>;
}

export const coalesce = <T>(expr: SQLWrapper, fallback: SQLWrapper | T): SQL<NonNullable<T>> =>
  sql<NonNullable<T>>`COALESCE(${expr}, ${fallback})`;

export const nullif = <T>(a: SQLWrapper, b: SQLWrapper | T): SQL<T | null> =>
  sql<T | null>`NULLIF(${a}, ${b})`;

export const lower = (expr: SQLWrapper): SQL<string> => sql<string>`LOWER(${expr})`;
export const upper = (expr: SQLWrapper): SQL<string> => sql<string>`UPPER(${expr})`;
export const trim = (expr: SQLWrapper): SQL<string> => sql<string>`TRIM(${expr})`;
export const length = (expr: SQLWrapper): SQL<number> =>
  sql<number>`LENGTH(${expr})`.mapWith(Number);

export function substring(
  expr: SQLWrapper,
  start: SQLWrapper | number,
  len?: SQLWrapper | number,
): SQL<string> {
  return len !== undefined
    ? sql<string>`SUBSTR(${expr}, ${start}, ${len})`
    : sql<string>`SUBSTR(${expr}, ${start})`;
}

export function concatWithSeparator(
  separator: SQLWrapper | string,
  ...exprs: readonly (SQLWrapper | string)[]
): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const sep = typeof separator === "string" ? sql`CAST(${separator} AS text)` : sql`${separator}`;
  const parts = exprs.map((e) => (typeof e === "string" ? sql`CAST(${e} AS text)` : sql`${e}`));
  return sql<string>`CONCAT_WS(${sep}, ${sql.join(parts, sql`, `)})`;
}

export const abs = (expr: SQLWrapper): SQL<number> => sql<number>`ABS(${expr})`.mapWith(Number);
export const ceil = (expr: SQLWrapper): SQL<number> => sql<number>`CEIL(${expr})`.mapWith(Number);
export const floor = (expr: SQLWrapper): SQL<number> => sql<number>`FLOOR(${expr})`.mapWith(Number);

export function round(expr: SQLWrapper, digits?: number): SQL<number> {
  return (
    digits !== undefined ? sql<number>`ROUND(${expr}, ${digits})` : sql<number>`ROUND(${expr})`
  ).mapWith(Number);
}

export const mod = (a: SQLWrapper, b: SQLWrapper | number): SQL<number> =>
  sql<number>`MOD(${a}, ${b})`.mapWith(Number);
export const power = (base: SQLWrapper, exponent: SQLWrapper | number): SQL<number> =>
  sql<number>`POWER(${base}, ${exponent})`.mapWith(Number);
export const sqrt = (expr: SQLWrapper): SQL<number> => sql<number>`SQRT(${expr})`.mapWith(Number);

export const currentTimestamp = (): SQL<Date> =>
  sql<Date>`CURRENT_TIMESTAMP`.mapWith((value) => {
    if (value instanceof Date) return value;
    const raw = String(value);
    // SQLite CURRENT_TIMESTAMP has no offset and is always UTC.
    return new Date(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw,
    );
  });
export const currentDate = (): SQL<string> => sql<string>`CURRENT_DATE`;
export const currentTime = (): SQL<string> => sql<string>`CURRENT_TIME`;
export const literal = <T>(value: T): SQL<T> => sql<T>`${value}`;

/** Wraps a scalar or expression subquery in parentheses: `(<subquery>)`. */
export const nest = <T = unknown>(subquery: SQLWrapper): SQL<T> => sql<T>`(${subquery})`;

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

/** Safe case-sensitive substring filter (`column LIKE '%escaped%' ESCAPE '\'`). */
export const contains = (column: SQLWrapper, value: string): SQL =>
  buildLike(column, value, "contains");

/** Safe case-sensitive prefix filter (`column LIKE 'escaped%' ESCAPE '\'`). */
export const startsWith = (column: SQLWrapper, value: string): SQL =>
  buildLike(column, value, "startsWith");

/** Safe case-sensitive suffix filter (`column LIKE '%escaped' ESCAPE '\'`). */
export const endsWith = (column: SQLWrapper, value: string): SQL =>
  buildLike(column, value, "endsWith");

/** Atomic SQL increment expression (`column + by`), useful inside `.update().set(...)`. */
export const increment = (column: SQLWrapper, by = 1): SQL<number> =>
  sql<number>`${column} + ${by}`;

/** Atomic SQL decrement expression (`column - by`), useful inside `.update().set(...)`. */
export const decrement = (column: SQLWrapper, by = 1): SQL<number> =>
  sql<number>`${column} - ${by}`;
