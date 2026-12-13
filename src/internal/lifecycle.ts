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
import { whereAll } from "../sql/expressions.js";
import type {
  CursorSpec,
  DialectReadOptions,
  DialectRepositoryOptions,
  RepositoryUpdateOptions,
} from "./contracts.js";
import { normalizePaginate, requireWriteWhere } from "./plans.js";
import { cursorOrder, type WindowOptions } from "./window.js";
import { writePolicy } from "./writes.js";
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

export interface RepoView {
  filter?: SQL | undefined;
  deleted?: "all" | "only";
}
export function createRepoHelpers<TTable extends Table>(
  table: TTable,
  options: DialectRepositoryOptions<TTable, Column, Column>,
  factoryName: string,
  view: RepoView = {},
) {
  const policy = writePolicy(table, options);
  const idKey = resolveTableColumnKey(table, options.idColumn);
  if (options.idKey !== undefined && options.idKey !== idKey)
    throw new TypeError("idKey must match idColumn");
  if (view.deleted === "only" && !options.deletedAtColumn)
    throw new TypeError("onlyDeleted requires deletedAtColumn");
  const scoped = (where: SQL) => ({
    ...view,
    filter: whereAll(view.filter, requireWriteWhere(where)),
  });
  const deleteFilter = (where: SQL) =>
    whereAll(
      requireWriteWhere(where),
      view.filter,
      view.deleted === "only" ? isNotNull(options.deletedAtColumn!) : undefined,
    )!;
  const assertInsertable = () => {
    if (view.filter || view.deleted === "only")
      throw new TypeError("Cannot insert or upsert through a filtered repository");
  };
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
    where = whereAll(view.filter, where);
    if (!options.deletedAtColumn) return where;
    if (view.deleted === "only") return whereAll(where, isNotNull(options.deletedAtColumn));
    if (view.deleted === "all" || includeDeleted) return where;
    return whereAll(where, isNull(options.deletedAtColumn));
  };

  const stampInsert = (row: Record<string, unknown>): Record<string, unknown> => {
    assertInsertable();
    policy.validate(row, "insert");
    const create = createdAtKey && row[createdAtKey as string] === undefined;
    const update = updatedAtKey && row[updatedAtKey as string] === undefined;
    if (!create && !update) return row;
    const now = getNow();
    const next = { ...row };
    if (create) next[createdAtKey as string] = stamp(options.createdAtColumn, now);
    if (update) next[updatedAtKey as string] = stamp(options.updatedAtColumn, now);
    return next;
  };

  const stampInsertRows = <TRow>(rows: readonly TRow[]): readonly TRow[] => {
    assertInsertable();
    return options.writable || createdAtKey || updatedAtKey
      ? rows.map((row) => stampInsert(row as Record<string, unknown>) as TRow)
      : rows;
  };

  const stampUpdatedAt = (patch: Record<string, unknown>): Record<string, unknown> => {
    policy.validate(patch, "update");
    if (options.versionColumn) patch = { ...patch, ...policy.bump };
    return !updatedAtKey || patch[updatedAtKey as string] !== undefined
      ? patch
      : { ...patch, [updatedAtKey]: stamp(options.updatedAtColumn, getNow()) };
  };
  const lifecycle = (condition: SQL, action: "softDelete" | "restore") => {
    if (!options.deletedAtColumn || !deletedAtKey) {
      const method = action === "softDelete" ? "softDeleteById" : "restoreById";
      throw new Error(`${method} requires \`deletedAtColumn\` to be configured on ${factoryName}.`);
    }
    const nowVal = getNow();
    const patch: Record<string, unknown> = {
      ...policy.bump,
      [deletedAtKey]: action === "softDelete" ? stamp(options.deletedAtColumn, nowVal) : null,
    };
    if (updatedAtKey) patch[updatedAtKey as string] = stamp(options.updatedAtColumn, nowVal);
    const where = whereAll(
      deleteFilter(condition),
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

  const buildCursorOpts = (
    cursorOpts: WindowOptions & {
      orderBy: readonly CursorSpec<TTable>[];
      cursor?: string | null | undefined;
      limit?: number | undefined;
      where?: SQL | undefined;
      includeDeleted?: boolean | undefined;
    },
  ) => {
    const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
    return {
      table,
      orderBy: cursorOrder(cursorOpts, options.idColumn, String(idKey)),
      before: cursorOpts.before,
      after: cursorOpts.after,
      strict: cursorOpts.strict,
      ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
      ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
      ...(effectiveWhere ? { where: effectiveWhere } : {}),
    };
  };

  const buildUpsertOpts = (upsertOpts: {
    target?: unknown;
    updateColumns?: readonly PropertyKey[] | undefined;
    excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[] | undefined;
    chunkSize?: number | undefined;
    returning?: boolean | undefined;
  }) => ({
    ...upsertOpts,
    versionColumn: options.versionColumn,
    target: upsertOpts.target ?? options.idColumn,
    excludeFromUpdate: [
      ...policy.excluded,
      ...defaultUpsertExclude,
      ...(upsertOpts.excludeFromUpdate ?? []),
    ],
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
    idKey,
    policy,
    applySoftDeleteFilter,
    stampInsert,
    stampInsertRows,
    stampUpdatedAt,
    lifecycle,
    deleteFilter,
    scoped,
    buildLifecycleUpdate: (id: unknown, action: "softDelete" | "restore") =>
      lifecycle(eq(options.idColumn, id), action),
    buildFindByIdsOpts,
    buildFindManyOpts,
    buildPaginateOpts,
    buildCursorOpts,
    conflictWhere,
    buildUpsertOpts,
    buildUpdateManyOpts,
  };
}
