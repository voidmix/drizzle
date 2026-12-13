import {
  eq,
  isNotNull,
  isNull,
  Column,
  type InferInsertModel,
  type SQL,
  type Table,
} from "drizzle-orm";
import { resolveTableColumnKey } from "../sql/columns.js";
import type { KeysetColumnSpec } from "../sql/cursor.js";
import { whereAll } from "../sql/expressions.js";
import type {
  DialectReadOptions,
  DialectRepositoryOptions,
  RepositoryUpdateOptions,
} from "./contracts.js";
import { normalizePaginate, requireWriteWhere } from "./plans.js";
// Convert the same clock reading independently for each lifecycle column.
function stamp(column: Column | undefined, value: Date | string | number) {
  if (column?.columnType === "SQLiteTimestamp" && typeof value === "string") {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()))
      throw new TypeError("Invalid SQLite timestamp from now()");
    return date;
  }
  if (value instanceof Date) {
    if (column?.columnType === "SQLiteInteger") return value.getTime();
    if (column?.columnType === "SQLiteText") return value.toISOString();
  }
  return value;
}

export function createRepoHelpers<TTable extends Table>(
  table: TTable,
  options: DialectRepositoryOptions<TTable, Column, Column>,
  factoryName: string,
) {
  const idKey = options.idKey ?? resolveTableColumnKey(table, options.idColumn);
  const createdAtKey = options.createdAtColumn
    ? resolveTableColumnKey(table, options.createdAtColumn)
    : undefined;
  const updatedAtKey = options.updatedAtColumn
    ? resolveTableColumnKey(table, options.updatedAtColumn)
    : undefined;
  const deletedAtKey = options.deletedAtColumn
    ? resolveTableColumnKey(table, options.deletedAtColumn)
    : undefined;
  const getNow = options.now ?? (() => new Date());
  const defaultUpsertExclude: (keyof TTable["_"]["columns"])[] = [idKey];
  if (createdAtKey) defaultUpsertExclude.push(createdAtKey);
  if (deletedAtKey) defaultUpsertExclude.push(deletedAtKey);

  // DO NOTHING RETURNING yields no row. Read back by the actual unique target, not necessarily id.
  const conflictWhere = (row: InferInsertModel<TTable>, target: unknown = options.idColumn) => {
    const columns = Array.isArray(target) ? target : [target];
    const predicates = columns.map((column: unknown) => {
      if (!(column instanceof Column))
        throw new Error("Cannot read back an expression conflict target");
      const key = resolveTableColumnKey(table, column);
      const value = (row as Record<string, unknown>)[key as string];
      if (value === undefined || value === null)
        throw new Error("Missing upsert conflict key: " + String(key));
      return eq(column, value);
    });
    const where = whereAll(...predicates);
    if (!where) throw new Error("Missing upsert conflict target");
    return where;
  };

  const applySoftDeleteFilter = (
    where: SQL | undefined,
    includeDeleted?: boolean,
  ): SQL | undefined => {
    if (!options.deletedAtColumn || includeDeleted) return where;
    return whereAll(where, isNull(options.deletedAtColumn));
  };

  const stampInsert = (row: Record<string, unknown>): Record<string, unknown> => {
    const create = createdAtKey && row[createdAtKey as string] === undefined;
    const update = updatedAtKey && row[updatedAtKey as string] === undefined;
    if (!create && !update) return row;
    const now = getNow();
    const next = { ...row };
    if (create) next[createdAtKey as string] = stamp(options.createdAtColumn, now);
    if (update) next[updatedAtKey as string] = stamp(options.updatedAtColumn, now);
    return next;
  };

  const stampInsertRows = <TRow>(rows: readonly TRow[]): readonly TRow[] =>
    createdAtKey || updatedAtKey
      ? rows.map((row) => stampInsert(row as Record<string, unknown>) as TRow)
      : rows;

  const stampUpdatedAt = (patch: Record<string, unknown>): Record<string, unknown> =>
    !updatedAtKey || patch[updatedAtKey as string] !== undefined
      ? patch
      : { ...patch, [updatedAtKey]: stamp(options.updatedAtColumn, getNow()) };

  const buildLifecycleUpdate = (id: unknown, action: "softDelete" | "restore") => {
    if (!options.deletedAtColumn || !deletedAtKey) {
      const method = action === "softDelete" ? "softDeleteById" : "restoreById";
      throw new Error(`${method} requires \`deletedAtColumn\` to be configured on ${factoryName}.`);
    }
    const nowVal = getNow();
    const patch: Record<string, unknown> = {
      [deletedAtKey]: action === "softDelete" ? stamp(options.deletedAtColumn, nowVal) : null,
    };
    if (updatedAtKey) patch[updatedAtKey as string] = stamp(options.updatedAtColumn, nowVal);
    const where = whereAll(
      eq(options.idColumn, id),
      action === "softDelete"
        ? isNull(options.deletedAtColumn)
        : isNotNull(options.deletedAtColumn),
    );
    return { patch, where };
  };

  const buildFindByIdsOpts = (
    readOpts?: DialectReadOptions & { chunkSize?: number | undefined },
  ) => {
    const softFilter = applySoftDeleteFilter(undefined, readOpts?.includeDeleted);
    return {
      ...(softFilter ? { where: softFilter } : {}),
      ...(readOpts?.chunkSize !== undefined ? { chunkSize: readOpts.chunkSize } : {}),
    };
  };

  const buildFindManyOpts = <
    TQuery extends { where?: SQL | undefined; includeDeleted?: boolean | undefined },
  >(
    queryOpts: TQuery,
  ) => {
    const { includeDeleted, where, ...rest } = queryOpts;
    const effectiveWhere = applySoftDeleteFilter(where, includeDeleted);
    return { table, ...rest, ...(effectiveWhere ? { where: effectiveWhere } : {}) };
  };

  const buildPaginateOpts = <TOrder>(pageOpts: {
    page: number;
    pageSize: number;
    where?: SQL | undefined;
    orderBy?: TOrder;
    includeDeleted?: boolean | undefined;
  }) => {
    const { page, pageSize, offset } = normalizePaginate(pageOpts.page, pageOpts.pageSize);
    const effectiveWhere = applySoftDeleteFilter(pageOpts.where, pageOpts.includeDeleted);
    return {
      page,
      pageSize,
      queryOpts: {
        table,
        ...(effectiveWhere ? { where: effectiveWhere } : {}),
        ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
        limit: pageSize,
        offset,
      },
    };
  };

  const buildCursorOpts = (cursorOpts: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null | undefined;
    limit?: number | undefined;
    where?: SQL | undefined;
    includeDeleted?: boolean | undefined;
  }) => {
    const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
    return {
      table,
      orderBy: cursorOpts.orderBy,
      ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
      ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
      ...(effectiveWhere ? { where: effectiveWhere } : {}),
    };
  };

  const buildUpsertOpts = (upsertOpts: {
    target?: unknown;
    excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[] | undefined;
    chunkSize?: number | undefined;
    returning?: boolean | undefined;
  }) => ({
    target: upsertOpts.target ?? options.idColumn,
    excludeFromUpdate: [...defaultUpsertExclude, ...(upsertOpts.excludeFromUpdate ?? [])],
    ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
    ...(upsertOpts.returning === false
      ? { returning: false as const }
      : { returning: true as const }),
  });

  const buildUpdateManyOpts = (updateOpts: RepositoryUpdateOptions<TTable, Column>) => ({
    where: applySoftDeleteFilter(requireWriteWhere(updateOpts.where), updateOpts.includeDeleted)!,
    set: Object.keys(updateOpts.set).length ? stampUpdatedAt(updateOpts.set) : updateOpts.set,
    idColumn: options.idColumn,
    ...(updateOpts.limit !== undefined ? { limit: updateOpts.limit } : {}),
    ...(updateOpts.orderBy ? { orderBy: updateOpts.orderBy } : {}),
    ...(updateOpts.returning ? { returning: true as const } : { returning: false as const }),
  });

  return {
    applySoftDeleteFilter,
    stampInsert,
    stampInsertRows,
    stampUpdatedAt,
    buildLifecycleUpdate,
    buildFindByIdsOpts,
    buildFindManyOpts,
    buildPaginateOpts,
    buildCursorOpts,
    conflictWhere,
    buildUpsertOpts,
    buildUpdateManyOpts,
  };
}
