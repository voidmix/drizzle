import {
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  sql,
  type Column,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";
import { conflictUpdateColumns, resolveTableColumnKey } from "../sql/columns.js";
import { buildKeysetCursor, extractKeysetCursor, type KeysetColumnSpec } from "../sql/cursor.js";
import { escapeLikePattern, whereAll } from "../sql/expressions.js";
import { chunkArray, computeSafeBatchSize } from "../sql/utils.js";
import { DbNotFoundError } from "./errors.js";
import {
  buildCursorPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
  type OffsetPage,
} from "./pagination.js";

type MaybePromise<T, TMode extends "async" | "sync"> = TMode extends "async" ? Promise<T> : T;

export interface DialectReadOptions {
  /** Include soft-deleted rows when `deletedAtColumn` is configured (default: false). */
  includeDeleted?: boolean | undefined;
}

export interface DialectBatchInsertOptions {
  chunkSize?: number | undefined;
  onConflictDoNothing?: boolean | undefined;
}

export interface DialectCursorPaginateOptions<TTable extends Table> {
  table: TTable;
  orderBy: readonly KeysetColumnSpec[];
  cursor?: string | null | undefined;
  limit?: number | undefined;
  where?: SQL | undefined;
}

export interface DialectFindManyOptions<TTable extends Table, TColumn extends Column> {
  table: TTable;
  where?: SQL | undefined;
  orderBy?: SQL | TColumn | readonly (SQL | TColumn)[] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface DialectUpsertOptions<TTable extends Table, TIndexColumn> {
  target: TIndexColumn | TIndexColumn[];
  excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[] | undefined;
  chunkSize?: number | undefined;
}

export interface DialectUpdateManyBaseOptions<TTable extends Table, TColumn extends Column> {
  where: SQL;
  set: Partial<InferInsertModel<TTable>> | Record<string, unknown>;
  /** Optional row cap; requires `idColumn` when specified. */
  limit?: number | undefined;
  orderBy?: SQL | TColumn | readonly (SQL | TColumn)[] | undefined;
  idColumn?: TColumn | undefined;
}

export interface DialectRepositoryOptions<
  TTable extends Table,
  TIdColumn extends Column,
  TColumn extends Column,
> {
  idColumn: TIdColumn;
  idKey?: keyof TTable["_"]["columns"] | undefined;
  /** Optional `created_at` column stamped on insert when omitted and auto-excluded from upsert updates. */
  createdAtColumn?: TColumn | undefined;
  /** Optional `updated_at` column automatically stamped on insert, update & upsert when omitted. */
  updatedAtColumn?: TColumn | undefined;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: TColumn | undefined;
  /** Clock provider for `createdAtColumn` / `updatedAtColumn` / `deletedAtColumn`. */
  now?: (() => Date | string | number) | undefined;
}

export interface DialectRepositoryMethods<
  TTable extends Table,
  TId,
  TColumn extends Column,
  TIndexColumn,
  TMode extends "async" | "sync",
> {
  findById(
    id: TId,
    options?: DialectReadOptions,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  findByIdOrThrow(
    id: TId,
    options?: DialectReadOptions & { message?: string | undefined },
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  findByIds(
    ids: readonly TId[],
    options?: DialectReadOptions & { chunkSize?: number | undefined },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  findOne(
    where: SQL,
    options?: DialectReadOptions,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  findOneOrThrow(
    where: SQL,
    options?: DialectReadOptions & { message?: string | undefined },
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  findMany(
    options?: Omit<DialectFindManyOptions<TTable, TColumn>, "table"> & DialectReadOptions,
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL | undefined;
    orderBy?: DialectFindManyOptions<TTable, TColumn>["orderBy"];
    includeDeleted?: boolean | undefined;
  }): MaybePromise<OffsetPage<InferSelectModel<TTable>>, TMode>;
  cursorPaginate(options: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null | undefined;
    limit?: number | undefined;
    where?: SQL | undefined;
    includeDeleted?: boolean | undefined;
  }): MaybePromise<CursorPage<InferSelectModel<TTable>>, TMode>;
  count(where?: SQL, options?: DialectReadOptions): MaybePromise<number, TMode>;
  exists(where: SQL, options?: DialectReadOptions): MaybePromise<boolean, TMode>;
  existsById(id: TId, options?: DialectReadOptions): MaybePromise<boolean, TMode>;
  insert(row: InferInsertModel<TTable>): MaybePromise<InferSelectModel<TTable>, TMode>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: DialectBatchInsertOptions,
  ): MaybePromise<{ insertedChunks: number; totalRows: number }, TMode>;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options: Partial<DialectUpsertOptions<TTable, TIndexColumn>> & { returning: false },
  ): MaybePromise<number, TMode>;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<DialectUpsertOptions<TTable, TIndexColumn>> & {
      returning?: true | undefined;
    },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  upsertOne(
    row: InferInsertModel<TTable>,
    options?: Partial<Omit<DialectUpsertOptions<TTable, TIndexColumn>, "chunkSize">>,
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  updateById(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: DialectReadOptions,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  updateByIdOrThrow(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: DialectReadOptions & { message?: string | undefined },
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  updateMany(
    options: Omit<DialectUpdateManyBaseOptions<TTable, TColumn>, "idColumn"> &
      DialectReadOptions & { returning: true },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  updateMany(
    options: Omit<DialectUpdateManyBaseOptions<TTable, TColumn>, "idColumn"> &
      DialectReadOptions & { returning?: false | undefined },
  ): MaybePromise<number, TMode>;
  deleteById(id: TId): MaybePromise<boolean, TMode>;
  deleteByIds(
    ids: readonly TId[],
    options?: { chunkSize?: number | undefined },
  ): MaybePromise<number, TMode>;
  deleteWhere(where: SQL): MaybePromise<number, TMode>;
  softDeleteById(id: TId): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  restoreById(id: TId): MaybePromise<InferSelectModel<TTable> | null, TMode>;
}

export interface DialectEnhancedMethods<
  TTableBase extends Table,
  TColumn extends Column,
  TIndexColumn,
  TMode extends "async" | "sync",
> {
  count<TTable extends TTableBase>(table: TTable, where?: SQL): MaybePromise<number, TMode>;
  exists<TTable extends TTableBase>(table: TTable, where: SQL): MaybePromise<boolean, TMode>;
  findMany<TTable extends TTableBase>(
    options: DialectFindManyOptions<TTable, TColumn>,
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  findByIds<TTable extends TTableBase, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL | undefined; chunkSize?: number | undefined },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  findManyAndCount<TTable extends TTableBase>(
    options: DialectFindManyOptions<TTable, TColumn>,
  ): MaybePromise<{ items: InferSelectModel<TTable>[]; total: number }, TMode>;
  cursorPaginate<TTable extends TTableBase>(
    options: DialectCursorPaginateOptions<TTable>,
  ): MaybePromise<CursorPage<InferSelectModel<TTable>>, TMode>;
  batchInsert<TTable extends TTableBase>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options?: DialectBatchInsertOptions,
  ): MaybePromise<{ insertedChunks: number; totalRows: number }, TMode>;
  upsert<TTable extends TTableBase>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: DialectUpsertOptions<TTable, TIndexColumn> & { returning: false },
  ): MaybePromise<number, TMode>;
  upsert<TTable extends TTableBase>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: DialectUpsertOptions<TTable, TIndexColumn> & { returning?: true | undefined },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  updateMany<TTable extends TTableBase>(
    table: TTable,
    options: DialectUpdateManyBaseOptions<TTable, TColumn> & { returning: true },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  updateMany<TTable extends TTableBase>(
    table: TTable,
    options: DialectUpdateManyBaseOptions<TTable, TColumn> & { returning?: false | undefined },
  ): MaybePromise<number, TMode>;
  deleteByIds<TTable extends TTableBase, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL | undefined; chunkSize?: number | undefined },
  ): MaybePromise<number, TMode>;
  deleteWhere<TTable extends TTableBase>(table: TTable, where: SQL): MaybePromise<number, TMode>;
}

export function normalizeOrderBy<T>(orderBy?: T | readonly T[]): T[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as T];
}

export function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

export function prepareBatchChunks<TTable extends Table, TRow>(
  table: TTable,
  rows: readonly TRow[],
  chunkSize: number | undefined,
  maxBindParams: number,
): TRow[][] {
  const colCount = Object.keys(getTableColumns(table)).length;
  return chunkArray(rows, chunkSize ?? computeSafeBatchSize(colCount, maxBindParams));
}

export function prepareIdChunks<TId>(
  ids: readonly TId[],
  chunkSize: number | undefined,
  maxBindParams: number,
): TId[][] {
  return chunkArray([...new Set(ids)], chunkSize ?? maxBindParams);
}

export function prepareCursorQuery(options: {
  orderBy: readonly KeysetColumnSpec[];
  cursor?: string | null | undefined;
  limit?: number | undefined;
  where?: SQL | undefined;
}) {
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

const SAFE_SQL_TYPE_RE =
  /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?(?:\s+[a-zA-Z_][a-zA-Z0-9_]*){0,4}(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])*$/;

const FORBIDDEN_TYPE_KEYWORDS = new Set([
  "select",
  "union",
  "from",
  "where",
  "or",
  "and",
  "drop",
  "alter",
  "insert",
  "update",
  "delete",
  "exec",
  "execute",
  "create",
  "grant",
  "revoke",
  "into",
  "join",
  "having",
  "limit",
  "offset",
  "returning",
  "case",
  "when",
  "then",
  "else",
  "end",
]);

function assertSafeSqlType(typeName: string): string {
  const trimmed = typeName.trim();
  if (!trimmed || !SAFE_SQL_TYPE_RE.test(trimmed)) {
    throw new Error(`Invalid SQL cast type: "${typeName}"`);
  }
  const baseWords = trimmed
    .replace(/\([^)]*\)/g, "")
    .replace(/\[\]/g, "")
    .split(/[\s.]+/)
    .filter(Boolean);
  for (const word of baseWords) {
    if (FORBIDDEN_TYPE_KEYWORDS.has(word.toLowerCase())) {
      throw new Error(`Invalid SQL cast type keyword "${word}" in "${typeName}"`);
    }
  }
  return trimmed;
}

export function buildCastExpr<T = unknown>(expr: SQLWrapper, rawType: string): SQL<T> {
  const safeType = assertSafeSqlType(rawType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}

export function buildIlikeExpr(
  column: SQLWrapper,
  value: string,
  mode: "contains" | "startsWith" | "endsWith",
): SQL {
  const escaped = escapeLikePattern(value);
  const pattern =
    mode === "contains" ? `%${escaped}%` : mode === "startsWith" ? `${escaped}%` : `%${escaped}`;
  return sql`${column} ILIKE ${pattern} ESCAPE '\\'`;
}

function normalizePaginate(rawPage: number, rawPageSize: number) {
  const page = Math.max(1, Math.floor(rawPage));
  const pageSize = clampLimit(rawPageSize, { defaultLimit: 25, maxLimit: 200 });
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function createRepoHelpers<TTable extends Table>(
  table: TTable,
  options: DialectRepositoryOptions<TTable, Column, Column>,
  defaultNow: () => Date | string | number,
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
  const getNow = options.now ?? defaultNow;
  const defaultUpsertExclude: (keyof TTable["_"]["columns"])[] = createdAtKey
    ? [idKey, createdAtKey]
    : [idKey];

  const applySoftDeleteFilter = (
    where: SQL | undefined,
    includeDeleted?: boolean,
  ): SQL | undefined => {
    if (!options.deletedAtColumn || includeDeleted) return where;
    return whereAll(where, isNull(options.deletedAtColumn));
  };

  const stampInsert = (row: Record<string, unknown>): Record<string, unknown> => {
    let next = row;
    let nowVal: Date | string | number | undefined;
    if (createdAtKey && !((createdAtKey as string) in next)) {
      nowVal = getNow();
      next = { ...next, [createdAtKey]: nowVal };
    }
    if (updatedAtKey && !((updatedAtKey as string) in next)) {
      next = { ...next, [updatedAtKey]: nowVal ?? getNow() };
    }
    return next;
  };

  const stampInsertRows = <TRow>(rows: readonly TRow[]): readonly TRow[] =>
    createdAtKey || updatedAtKey
      ? rows.map((row) => stampInsert(row as Record<string, unknown>) as TRow)
      : rows;

  const stampUpdatedAt = (patch: Record<string, unknown>): Record<string, unknown> =>
    !updatedAtKey || (updatedAtKey as string) in patch
      ? patch
      : { ...patch, [updatedAtKey]: getNow() };

  const buildLifecycleUpdate = (id: unknown, action: "softDelete" | "restore") => {
    if (!options.deletedAtColumn || !deletedAtKey) {
      const method = action === "softDelete" ? "softDeleteById" : "restoreById";
      throw new Error(`${method} requires \`deletedAtColumn\` to be configured on ${factoryName}.`);
    }
    const nowVal = getNow();
    const patch: Record<string, unknown> = {
      [deletedAtKey]: action === "softDelete" ? nowVal : null,
    };
    if (updatedAtKey) patch[updatedAtKey as string] = nowVal;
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
    excludeFromUpdate: upsertOpts.excludeFromUpdate ?? defaultUpsertExclude,
    ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
    ...(upsertOpts.returning === false
      ? { returning: false as const }
      : { returning: true as const }),
  });

  const buildUpdateManyOpts = (updateOpts: {
    where: SQL;
    set: Record<string, unknown>;
    limit?: number | undefined;
    orderBy?: unknown;
    includeDeleted?: boolean | undefined;
    returning?: boolean | undefined;
  }) => ({
    where: applySoftDeleteFilter(updateOpts.where, updateOpts.includeDeleted)!,
    set: stampUpdatedAt(updateOpts.set),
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
    buildUpsertOpts,
    buildUpdateManyOpts,
  };
}

export function applyRepoExtensions<TBase extends object, TExtra extends Record<string, unknown>>(
  base: TBase,
  extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
): TBase & TExtra {
  let combined = base as TBase & Record<string, unknown>;
  for (const ext of extensions) {
    combined = Object.assign(combined, ext(combined as never));
  }
  return combined as TBase & TExtra;
}

export function requireFound<T>(record: T | null, message: string): T {
  if (!record) throw new DbNotFoundError(message);
  return record;
}
