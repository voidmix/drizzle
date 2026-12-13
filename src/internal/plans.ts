import { getTableColumns, SQL, sql, type Column, type Table } from "drizzle-orm";
import { clampLimit, encodeCursor, type CursorPage } from "../core/pagination.js";
import { conflictUpdateColumns, resolveTableColumnKey } from "../sql/columns.js";
import { extractKeysetCursor } from "../sql/cursor.js";
import { whereAll, whereAny, increment } from "../sql/expressions.js";
import { computeSafeBatchSize } from "../sql/utils.js";
import { windowQuery, windowPage, type WindowOptions } from "./window.js";
export const PG_SAFE_BIND_PARAMS = 60_000;
export const SQLITE_SAFE_BIND_PARAMS = 900;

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

export function prepareCursorQuery(options: WindowOptions & { table: Table }) {
  const columns = getTableColumns(options.table);
  const keys = new Set<string>();
  for (const { key, column } of options.orderBy) {
    if (keys.has(key) || !Object.hasOwn(columns, key) || columns[key] !== column)
      throw new TypeError("Invalid or duplicate cursor key: " + key);
    keys.add(key);
  }
  const limit = clampLimit(options.limit, { defaultLimit: 25, maxLimit: 200 });
  return { limit, ...windowQuery(options) };
}
export function finalizeCursorPage<T>(
  rows: readonly T[],
  limit: number,
  options: WindowOptions,
): CursorPage<T> {
  return windowPage(rows, limit, options, (item) =>
    encodeCursor(extractKeysetCursor(item as Record<string, unknown>, options.orderBy)),
  );
}

export function prepareUpsertPlan<TTable extends Table, TRow extends object>(
  table: TTable,
  rows: readonly TRow[],
  options: {
    excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[] | undefined;
    updateColumns?: readonly PropertyKey[] | undefined;
    updateMode?: "all" | "provided" | undefined;
    chunkSize?: number | undefined;
    versionColumn?: Column | undefined;
    updatedAtColumn?: Column | undefined;
    skipUnchanged?: boolean | undefined;
    setWhere?: SQL | undefined;
  },
  maxBindParams: number,
) {
  // Ordinary upserts need one conflict assignment per writable column, regardless of row shape.
  if (
    options.updateMode !== "provided" &&
    !options.updateColumns &&
    !options.versionColumn &&
    !options.skipUnchanged
  ) {
    const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
    return [
      {
        chunks: prepareBatchChunks(table, rows, options.chunkSize, maxBindParams),
        setColumns,
        hasUpdateColumns: Object.keys(setColumns).length > 0,
        setWhere: options.setWhere,
      },
    ];
  }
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
    const comparable = entries.filter(([key]) => columns[key] !== options.updatedAtColumn);
    const changed = options.skipUnchanged
      ? comparable.length === 0
        ? sql`1 = 0`
        : whereAny(
            ...comparable.map(([key, expr]) => sql`${columns[key]} is distinct from ${expr}`),
          )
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
