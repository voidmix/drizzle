import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { LiteralUnion, Simplify } from "type-fest";
import { escapeLikePattern } from "../sql/expressions.js";
import { assertSafeSqlType, type InferSqlValue } from "../sql/utils.js";

export type PgCastType = LiteralUnion<
  | "text"
  | "varchar"
  | "integer"
  | "bigint"
  | "numeric"
  | "boolean"
  | "uuid"
  | "json"
  | "jsonb"
  | "timestamp"
  | "timestamptz"
  | "date"
  | "double precision"
  | "text[]"
  | "integer[]",
  string
>;

/**
 * Builds a typed PostgreSQL `CAST(expr AS <pgType>)` SQL expression.
 */
export function pgCast<T = unknown>(expr: SQLWrapper, pgType: PgCastType): SQL<T> {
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
 * Builds a typed PostgreSQL `jsonb_build_object(...)` SQL expression with inferred field value types.
 */
export function pgJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>> {
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql`'{}'::jsonb` as SQL<Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>>;
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    args.push(sql`CAST(${key} AS text)`, sql`${expr}`);
  }
  return sql`jsonb_build_object(${sql.join(args, sql`, `)})` as SQL<
    Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>
  >;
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

/**
 * Parameterized PostgreSQL JSONB containment check (`column @> CAST($1 AS jsonb)`).
 */
export function pgJsonbContains(column: SQLWrapper, subset: unknown): SQL {
  return sql`${column} @> CAST(${JSON.stringify(subset)} AS jsonb)`;
}

/**
 * Parameterized PostgreSQL JSONB top-level key existence check (`jsonb_exists(column, CAST($1 AS text))`).
 * Uses `jsonb_exists()` instead of the `?` operator to avoid placeholder collisions across drivers.
 */
export function pgJsonbHasKey(column: SQLWrapper, key: string): SQL {
  return sql`jsonb_exists(${column}, CAST(${key} AS text))`;
}
