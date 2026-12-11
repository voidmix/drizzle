import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { LiteralUnion } from "type-fest";
import { assertSafeSqlType } from "../sql/utils.js";

export type SqliteCastType = LiteralUnion<"TEXT" | "INTEGER" | "REAL" | "NUMERIC" | "BLOB", string>;

/**
 * Builds a typed SQLite `CAST(expr AS <sqliteType>)` SQL expression.
 */
export function sqliteCast<T = unknown>(expr: SQLWrapper, sqliteType: SqliteCastType): SQL<T> {
  const safeType = assertSafeSqlType(sqliteType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}

/**
 * Builds a typed SQLite string concatenation expression using `||`.
 */
export function sqliteConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const parts = exprs.map((e) => sql`${e}`);
  return sql<string>`(${sql.join(parts, sql` || `)})`;
}

/**
 * Builds a typed SQLite `INSTR(str, substr)` SQL expression (1-based index, 0 if not found).
 */
export function sqliteInstr(str: SQLWrapper, substr: SQLWrapper | string): SQL<number> {
  return sql<number>`INSTR(${str}, ${substr})`.mapWith(Number);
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
