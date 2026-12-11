import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { LiteralUnion } from "type-fest";
import { buildCastExpr } from "../core/_internal.js";

export type SqliteCastType = LiteralUnion<"TEXT" | "INTEGER" | "REAL" | "NUMERIC" | "BLOB", string>;

/**
 * Builds a typed SQLite `CAST(expr AS <sqliteType>)` SQL expression.
 */
export function sqliteCast<T = unknown>(expr: SQLWrapper, sqliteType: SqliteCastType): SQL<T> {
  return buildCastExpr<T>(expr, sqliteType);
}

/**
 * Builds a typed SQLite `json_object(...)` SQL expression.
 */
export function sqliteJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<string> {
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql<string>`'{}'`;
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    args.push(sql`${key}`, sql`${expr}`);
  }
  return sql<string>`json_object(${sql.join(args, sql`, `)})`;
}

/**
 * Builds a typed SQLite `coalesce(json_group_array(expr), '[]')` SQL expression.
 */
export function sqliteJsonAgg(expr: SQLWrapper): SQL<string> {
  return sql<string>`coalesce(json_group_array(${expr}), '[]')`;
}
