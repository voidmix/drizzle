import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNull,
  isNotNull,
  lt,
  or,
  sql,
  type Column,
  type SQL,
} from "drizzle-orm";
import type { CursorPayload } from "../core/pagination.js";

export type SortDirection = "asc" | "desc";

export interface KeysetColumnSpec<TKey extends string = string> {
  /** Property key on the returned row object (and cursor payload). */
  key: TKey;
  /** Drizzle column corresponding to `key`. */
  column: Column;
  /** Sort direction for this column. */
  direction: SortDirection;
}

function coerceCursorValueForColumn(column: Column, value: unknown): unknown {
  // The PG paginator projects the original text so microseconds survive a JS Date round trip.
  if (column.columnType === "PgTimestamp" && typeof value === "string") return sql`${value}`;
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
    if (!Object.hasOwn(cursorValues, spec.key) || cursorValues[spec.key] === undefined) {
      return { where: undefined, orderBy };
    }
  }

  const branches: SQL[] = [];
  const prefix: SQL[] = [];
  for (const { key, column, direction } of specs) {
    const value = coerceCursorValueForColumn(column, cursorValues[key]);
    // PostgreSQL sorts NULL above non-null values. SQLite sorts it below them.
    const nullsFirst = column.columnType.startsWith("SQLite")
      ? direction === "asc"
      : direction === "desc";
    let after: SQL | undefined;
    if (value === null) {
      if (nullsFirst) after = isNotNull(column);
    } else {
      const comparison = direction === "desc" ? lt(column, value) : gt(column, value);
      after = nullsFirst || column.notNull ? comparison : or(comparison, isNull(column));
    }
    if (after) branches.push(and(...prefix, after)!);
    prefix.push(value === null ? isNull(column) : eq(column, value));
  }

  return { where: or(...branches) ?? sql`1 = 0`, orderBy };
}

/**
 * Extracts a JSON-serializable keyset cursor payload from a fetched row.
 */
export function extractKeysetCursor(
  row: Record<string, unknown>,
  specs: readonly KeysetColumnSpec[],
): CursorPayload {
  const payload: CursorPayload = {};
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
