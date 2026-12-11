import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { escapeLikePattern } from "../sql/expressions.js";
import { assertSafeSqlType } from "../sql/utils.js";

/**
 * Builds a typed PostgreSQL `CAST(expr AS <pgType>)` SQL expression.
 */
export function pgCast<T = unknown>(expr: SQLWrapper, pgType: string): SQL<T> {
  const safeType = assertSafeSqlType(pgType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}

/**
 * Builds a typed PostgreSQL `CONCAT(...)` SQL expression (NULL-safe, casts string literals to `text`).
 */
export function pgConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const parts = exprs.map((e) => (typeof e === "string" ? sql`CAST(${e} AS text)` : sql`${e}`));
  return sql<string>`CONCAT(${sql.join(parts, sql`, `)})`;
}

/**
 * Builds a typed PostgreSQL `row_to_json(tableOrExpr)` SQL expression.
 */
export function pgRowToJson<T = Record<string, unknown>>(
  tableOrExpr: PgTable | SQLWrapper,
): SQL<T> {
  return sql<T>`row_to_json(${tableOrExpr})`;
}

/**
 * Builds a typed PostgreSQL `jsonb_build_object(...)` SQL expression.
 */
export function pgJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<{ [K in keyof TShape]: unknown }> {
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql`'{}'::jsonb` as SQL<{ [K in keyof TShape]: unknown }>;
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    const escapedKey = key.replaceAll("'", "''");
    args.push(sql.raw(`'${escapedKey}'`), sql`${expr}`);
  }
  return sql`jsonb_build_object(${sql.join(args, sql`, `)})` as SQL<{
    [K in keyof TShape]: unknown;
  }>;
}

/**
 * Builds a typed PostgreSQL `coalesce(json_agg(expr), '[]'::json)` expression.
 */
export function pgJsonAgg<TItem>(expr: SQL<TItem>): SQL<TItem[]> {
  return sql<TItem[]>`coalesce(json_agg(${expr}), '[]'::json)`;
}

/**
 * Builds a typed PostgreSQL `coalesce(jsonb_agg(expr), '[]'::jsonb)` expression.
 */
export function pgJsonbAgg<TItem>(expr: SQL<TItem>): SQL<TItem[]> {
  return sql<TItem[]>`coalesce(jsonb_agg(${expr}), '[]'::jsonb)`;
}

/**
 * PostgreSQL 18 native `uuidv7()` SQL expression.
 */
export function pgUuidV7(): SQL<string> {
  return sql<string>`uuidv7()`;
}

/**
 * Safe PostgreSQL case-insensitive substring filter (`column ILIKE '%escaped%' ESCAPE '\'`).
 */
export function pgIContains(column: SQLWrapper, value: string): SQL {
  return sql`${column} ILIKE ${`%${escapeLikePattern(value)}%`} ESCAPE '\\'`;
}

/**
 * Safe PostgreSQL case-insensitive prefix filter (`column ILIKE 'escaped%' ESCAPE '\'`).
 */
export function pgIStartsWith(column: SQLWrapper, value: string): SQL {
  return sql`${column} ILIKE ${`${escapeLikePattern(value)}%`} ESCAPE '\\'`;
}

/**
 * Safe PostgreSQL case-insensitive suffix filter (`column ILIKE '%escaped' ESCAPE '\'`).
 */
export function pgIEndsWith(column: SQLWrapper, value: string): SQL {
  return sql`${column} ILIKE ${`%${escapeLikePattern(value)}`} ESCAPE '\\'`;
}
