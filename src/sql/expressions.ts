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
