import { getTableColumns, SQL, sql, type Column, type Table } from "drizzle-orm";
import {
  buildCursorPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
} from "../core/pagination.js";
import { conflictUpdateColumns, resolveTableColumnKey } from "../sql/columns.js";
import { buildKeysetCursor, extractKeysetCursor, type KeysetColumnSpec } from "../sql/cursor.js";
import { whereAll, whereAny, increment } from "../sql/expressions.js";
import { computeSafeBatchSize } from "../sql/utils.js";
export function normalizeOrderBy<T>(orderBy?: T | readonly T[]): T[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as T];
}

export function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

export function requireWriteWhere(where: SQL): SQL {
  if (!(where instanceof SQL) || !where.queryChunks.length) {
    throw new TypeError("A non-empty where condition is required for bulk writes");
  }
  return where;
}

// Generate one slice at a time and keep the single-statement fast path.
function planChunks<T>(items: readonly T[], requested: number | undefined, max: number) {
  const size =
    requested === undefined
      ? max
      : Number.isFinite(requested)
        ? Math.min(max, Math.max(1, Math.floor(requested)))
        : 1;
  return {
    length: Math.ceil(items.length / size),
    items,
    *[Symbol.iterator]() {
      for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
    },
  };
}

export function prepareBatchChunks<TTable extends Table, TRow>(
  table: TTable,
  rows: readonly TRow[],
  chunkSize: number | undefined,
  maxBindParams: number,
) {
  const colCount = Object.keys(getTableColumns(table)).length;
  return planChunks(rows, chunkSize, computeSafeBatchSize(colCount, maxBindParams));
}

export function prepareIdChunks<TId>(
  ids: readonly TId[],
  chunkSize: number | undefined,
  maxBindParams: number,
) {
  return planChunks([...new Set(ids)], chunkSize, maxBindParams);
}

export function prepareCursorQuery(options: {
  table: Table;
  orderBy: readonly KeysetColumnSpec[];
  cursor?: string | null | undefined;
  limit?: number | undefined;
  where?: SQL | undefined;
}) {
  const keys = new Set<string>();
  for (const { key, column } of options.orderBy) {
    if (keys.has(key) || resolveTableColumnKey(options.table, column) !== key)
      throw new TypeError("Invalid or duplicate cursor key: " + key);
    keys.add(key);
  }
  const limit = clampLimit(options.limit, { defaultLimit: 25, maxLimit: 200 });
  const keyset = buildKeysetCursor(options.orderBy, decodeCursor(options.cursor));
  return { limit, where: whereAll(options.where, keyset.where), orderBy: keyset.orderBy };
}

export function finalizeCursorPage<T>(
  rows: readonly T[],
  limit: number,
  orderBy: readonly KeysetColumnSpec[],
): CursorPage<T> {
  return buildCursorPage(rows, limit, (item) =>
    encodeCursor(extractKeysetCursor(item as Record<string, unknown>, orderBy)),
  );
}

export function prepareUpsertPlan<TTable extends Table, TRow extends object>(
  table: TTable,
  rows: readonly TRow[],
  options: {
    excludeFromUpdate?: readonly PropertyKey[] | undefined;
    updateColumns?: readonly PropertyKey[] | undefined;
    updateMode?: "all" | "provided" | undefined;
    chunkSize?: number | undefined;
    versionColumn?: Column | undefined;
    skipUnchanged?: boolean | undefined;
    setWhere?: SQL | undefined;
  },
  maxBindParams: number,
) {
  const columns = getTableColumns(table) as Record<string, Column>;
  const whitelist = options.updateColumns && new Set(options.updateColumns);
  for (const key of whitelist ?? [])
    if (!Object.hasOwn(columns, key)) throw new TypeError("Unknown update column: " + String(key));
  const version = options.versionColumn;
  const excluded = new Set(options.excludeFromUpdate);
  if (version) excluded.add(resolveTableColumnKey(table, version));
  const expressions = Object.entries(conflictUpdateColumns(table) as Record<string, SQL>).filter(
    ([k]) => !excluded.has(k) && (!whitelist || whitelist.has(k)),
  );
  // Keep input order, including repeated conflict keys. Only adjacent equal shapes can share SQL.
  const groups: (readonly TRow[])[] = [];
  if (options.updateMode === "provided") {
    let last: string | undefined;
    let current: TRow[] = [];
    for (const row of rows) {
      const shape = JSON.stringify(
        Object.keys(row)
          .filter((key) => Reflect.get(row, key) !== undefined)
          .sort(),
      );
      if (last !== shape) {
        current = [];
        groups.push(current);
        last = shape;
      }
      current.push(row);
    }
  } else groups.push(rows);
  return groups.map((group) => {
    const entries =
      options.updateMode === "provided"
        ? expressions.filter(
            ([k]) => Object.hasOwn(group[0]!, k) && Reflect.get(group[0]!, k) !== undefined,
          )
        : expressions;
    const setColumns: Record<string, SQL> = Object.fromEntries(entries);
    if (version) setColumns[String(resolveTableColumnKey(table, version))] = increment(version);
    const changed = options.skipUnchanged
      ? whereAny(...entries.map(([key, expr]) => sql`${columns[key]} is distinct from ${expr}`))
      : undefined;
    return {
      chunks: prepareBatchChunks(table, group, options.chunkSize, maxBindParams),
      setColumns,
      hasUpdateColumns: entries.length > 0,
      setWhere: whereAll(options.setWhere, changed),
    };
  });
}

export function normalizePaginate(rawPage: number, rawPageSize: number) {
  const page = Math.max(1, normalizeNonNegativeInt(rawPage, 1));
  const pageSize = clampLimit(rawPageSize, { defaultLimit: 25, maxLimit: 200 });
  return { page, pageSize, offset: (page - 1) * pageSize };
}
