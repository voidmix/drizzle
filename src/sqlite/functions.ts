import { Column, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { LiteralUnion, Simplify } from "type-fest";
import { buildCastExpr } from "../sql/cast.js";
import type { InferSqlValue } from "../sql/utils.js";

export type SqliteCastType = LiteralUnion<"TEXT" | "INTEGER" | "REAL" | "NUMERIC" | "BLOB", string>;

function parseSqliteJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function jsonValue(expr: SQLWrapper): SQLWrapper {
  // JSON functions see SQLite's integer storage, bypassing Drizzle column decoders.
  if (!(expr instanceof Column)) return expr;
  if (expr.columnType === "SQLiteTextJson") return sql`json(${expr})`;
  if (expr.columnType === "SQLiteBlobJson") return sql`json(cast(${expr} as text))`;
  if (expr.columnType === "SQLiteBoolean") {
    return sql`json(case ${expr} when 1 then 'true' when 0 then 'false' else 'null' end)`;
  }
  return expr;
}

/** Builds a typed SQLite `CAST(expr AS <sqliteType>)` SQL expression. */
export const sqliteCast = <T = unknown>(expr: SQLWrapper, sqliteType: SqliteCastType): SQL<T> =>
  buildCastExpr<T>(expr, sqliteType);

/** Builds a typed SQLite string concatenation expression using `||`. */
export function sqliteConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  return sql<string>`(${sql.join(
    exprs.map((e) => sql`${e}`),
    sql` || `,
  )})`;
}

/** Builds a typed SQLite `INSTR(str, substr)` SQL expression (1-based index, 0 if not found). */
export const sqliteInstr = (str: SQLWrapper, substr: SQLWrapper | string): SQL<number> =>
  sql<number>`INSTR(${str}, ${substr})`.mapWith(Number);

/**
 * Builds a typed SQLite `json_object(...)` SQL expression with automatic JSON parsing
 * and inferred field value types (consistent with `pgJsonObject`).
 */
export function sqliteJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>> {
  type TResult = Simplify<{ [K in keyof TShape]: InferSqlValue<TShape[K]> }>;
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql<TResult>`'{}'`.mapWith((val) => parseSqliteJson<TResult>(val));
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    args.push(sql`${key}`, sql`${jsonValue(expr)}`);
  }
  return sql<TResult>`json_object(${sql.join(args, sql`, `)})`.mapWith((val) =>
    parseSqliteJson<TResult>(val),
  );
}

/**
 * Builds a typed SQLite `coalesce(json_group_array(expr), '[]')` SQL expression with automatic
 * JSON array parsing and inferred element types (consistent with `pgJsonAgg`).
 */
export const sqliteJsonAgg = <TExpr extends SQLWrapper>(expr: TExpr): SQL<InferSqlValue<TExpr>[]> =>
  sql<InferSqlValue<TExpr>[]>`coalesce(json_group_array(${jsonValue(expr)}), '[]')`.mapWith((val) =>
    parseSqliteJson<InferSqlValue<TExpr>[]>(val),
  );
/**
 * Safely quotes user search terms for SQLite FTS5 `MATCH` queries so punctuation
 * (hyphens, colons, quotes, operators) never triggers FTS5 syntax errors.
 */
export function formatFtsMatchQuery(input: string, options?: { prefix?: boolean }): string {
  const terms = input
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((term) => {
      const escaped = `"${term.replaceAll('"', '""')}"`;
      return options?.prefix ? `${escaped}*` : escaped;
    });
  return terms.join(" ");
}
