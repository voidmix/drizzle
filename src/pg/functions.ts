import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { LiteralUnion, Simplify } from "type-fest";
import { buildCastExpr } from "../sql/cast.js";
import { escapeLikePattern } from "../sql/expressions.js";
function buildIlikeExpr(
  column: SQLWrapper,
  value: string,
  mode: "contains" | "startsWith" | "endsWith",
): SQL {
  const escaped = escapeLikePattern(value);
  const pattern =
    mode === "contains" ? `%${escaped}%` : mode === "startsWith" ? `${escaped}%` : `%${escaped}`;
  return sql`${column} ILIKE ${pattern} ESCAPE '\\'`;
}

import type { InferSqlValue } from "../sql/utils.js";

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

/** Builds a typed PostgreSQL `CAST(expr AS <pgType>)` SQL expression. */
export const pgCast = <T = unknown>(expr: SQLWrapper, pgType: PgCastType): SQL<T> =>
  buildCastExpr<T>(expr, pgType);

/** Builds a typed PostgreSQL `CONCAT(...)` SQL expression (NULL-safe, casts string literals to `text`). */
export function pgConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const parts = exprs.map((e) => (typeof e === "string" ? sql`CAST(${e} AS text)` : sql`${e}`));
  return sql<string>`CONCAT(${sql.join(parts, sql`, `)})`;
}

/** Builds a typed PostgreSQL `row_to_json(tableOrExpr)` SQL expression. */
export const pgRowToJson = <T = Record<string, unknown>>(
  tableOrExpr: PgTable | SQLWrapper,
): SQL<T> => sql<T>`row_to_json(${tableOrExpr})`;

/** Builds a typed PostgreSQL `jsonb_build_object(...)` SQL expression with inferred field value types. */
export function pgJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>> {
  type TResult = Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>;
  const entries = Object.entries(shape);
  if (entries.length === 0) return sql`'{}'::jsonb` as SQL<TResult>;
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    args.push(sql`CAST(${key} AS text)`, sql`${expr}`);
  }
  return sql`jsonb_build_object(${sql.join(args, sql`, `)})` as SQL<TResult>;
}

/** Builds a typed PostgreSQL `coalesce(json_agg(expr), '[]'::json)` expression. */
export const pgJsonAgg = <TExpr extends SQLWrapper>(expr: TExpr): SQL<InferSqlValue<TExpr>[]> =>
  sql<InferSqlValue<TExpr>[]>`coalesce(json_agg(${expr}), '[]'::json)`;

/** Builds a typed PostgreSQL `coalesce(jsonb_agg(expr), '[]'::jsonb)` expression. */
export const pgJsonbAgg = <TExpr extends SQLWrapper>(expr: TExpr): SQL<InferSqlValue<TExpr>[]> =>
  sql<InferSqlValue<TExpr>[]>`coalesce(jsonb_agg(${expr}), '[]'::jsonb)`;

/** PostgreSQL 18 native `uuidv7()` SQL expression. */
export const pgUuidV7 = (): SQL<string> => sql<string>`uuidv7()`;

/** Safe PostgreSQL case-insensitive substring filter (`column ILIKE '%escaped%' ESCAPE '\'`). */
export const pgIContains = (column: SQLWrapper, value: string): SQL =>
  buildIlikeExpr(column, value, "contains");

/** Safe PostgreSQL case-insensitive prefix filter (`column ILIKE 'escaped%' ESCAPE '\'`). */
export const pgIStartsWith = (column: SQLWrapper, value: string): SQL =>
  buildIlikeExpr(column, value, "startsWith");

/** Safe PostgreSQL case-insensitive suffix filter (`column ILIKE '%escaped' ESCAPE '\'`). */
export const pgIEndsWith = (column: SQLWrapper, value: string): SQL =>
  buildIlikeExpr(column, value, "endsWith");

/** Parameterized PostgreSQL JSONB containment check through text to avoid driver double encoding. */
export const pgJsonbContains = (column: SQLWrapper, subset: unknown): SQL =>
  sql`${column} @> CAST(CAST(${JSON.stringify(subset)} AS text) AS jsonb)`;

/**
 * Parameterized PostgreSQL JSONB top-level key existence check (`jsonb_exists(column, CAST($1 AS text))`).
 * Uses `jsonb_exists()` instead of the `?` operator to avoid placeholder collisions across drivers.
 */
export const pgJsonbHasKey = (column: SQLWrapper, key: string): SQL =>
  sql`jsonb_exists(${column}, CAST(${key} AS text))`;

function jsonPath(path: readonly string[]) {
  if (!path.length) throw new TypeError("Expected a non-empty JSONB path");
  return sql`ARRAY[${sql.join(
    path.map((key) => sql`CAST(${key} AS text)`),
    sql`, `,
  )}]`;
}

export function pgJsonbSet(
  column: SQLWrapper,
  path: readonly string[],
  value: unknown,
  createMissing = true,
) {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Invalid JSONB value");
  return sql`jsonb_set(${column},${jsonPath(path)},CAST(CAST(${json} AS text) AS jsonb),${createMissing})`;
}
export const pgJsonbRemove = (column: SQLWrapper, path: readonly string[]) =>
  sql`${column} #- ${jsonPath(path)}`;
