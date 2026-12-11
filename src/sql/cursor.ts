import { and, asc, desc, eq, gt, lt, or, type Column, type SQL } from "drizzle-orm";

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
  for (let i = 0; i < specs.length; i += 1) {
    const current = specs[i]!;
    const currentVal = coerceCursorValueForColumn(current.column, cursorValues[current.key]);
    const cmp =
      current.direction === "desc"
        ? lt(current.column, currentVal)
        : gt(current.column, currentVal);

    if (i === 0) {
      branches.push(cmp);
    } else {
      const prefix: SQL[] = [];
      for (let j = 0; j < i; j += 1) {
        const prev = specs[j]!;
        const prevVal = coerceCursorValueForColumn(prev.column, cursorValues[prev.key]);
        prefix.push(eq(prev.column, prevVal));
      }
      const combined = and(...prefix, cmp);
      if (combined) branches.push(combined);
    }
  }

  return {
    where: branches.length === 1 ? branches[0] : or(...branches),
    orderBy,
  };
}

/**
 * Extracts a JSON-serializable keyset cursor payload from a fetched row.
 */
export function extractKeysetCursor(
  row: Record<string, unknown>,
  specs: readonly KeysetColumnSpec[],
): Record<string, string | number | boolean | null> {
  const payload: Record<string, string | number | boolean | null> = {};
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
