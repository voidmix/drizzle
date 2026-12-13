import { getTableColumns, SQL, type Table } from "drizzle-orm";
import {
  buildCursorPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
} from "../core/pagination.js";
import { conflictUpdateColumns, resolveTableColumnKey } from "../sql/columns.js";
import { buildKeysetCursor, extractKeysetCursor, type KeysetColumnSpec } from "../sql/cursor.js";
import { whereAll } from "../sql/expressions.js";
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

export function prepareUpsertPlan<TTable extends Table, TRow>(
  table: TTable,
  rows: readonly TRow[],
  options: {
    excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[] | undefined;
    chunkSize?: number | undefined;
  },
  maxBindParams: number,
) {
  const chunks = prepareBatchChunks(table, rows, options.chunkSize, maxBindParams);
  const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
  return { chunks, setColumns, hasUpdateColumns: Object.keys(setColumns).length > 0 };
}

export function normalizePaginate(rawPage: number, rawPageSize: number) {
  const page = Math.max(1, normalizeNonNegativeInt(rawPage, 1));
  const pageSize = clampLimit(rawPageSize, { defaultLimit: 25, maxLimit: 200 });
  return { page, pageSize, offset: (page - 1) * pageSize };
}
