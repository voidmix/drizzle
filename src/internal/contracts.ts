import type {
  GetColumnData,
  Column,
  InferInsertModel,
  InferSelectModel,
  SQL,
  Table,
} from "drizzle-orm";
import type { CursorPage, OffsetPage } from "../core/pagination.js";
import type { KeysetColumnSpec } from "../sql/cursor.js";
export type TableColumn<T extends Table> = T["_"]["columns"][keyof T["_"]["columns"]];
export type TableKey<T extends Table> = keyof T["_"]["columns"] & string;
export type CursorSpec<T extends Table> = KeysetColumnSpec<TableKey<T>>;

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
  set: { [K in keyof InferInsertModel<TTable>]?: InferInsertModel<TTable>[K] | SQL };
  /** Optional row cap; requires `idColumn` when specified. */
  limit?: number | undefined;
  orderBy?: SQL | TColumn | readonly (SQL | TColumn)[] | undefined;
  idColumn?: TColumn | undefined;
}

export type RepositoryUpdateOptions<TTable extends Table, TColumn extends Column> = Omit<
  DialectUpdateManyBaseOptions<TTable, TColumn>,
  "idColumn"
> &
  DialectReadOptions & { returning?: boolean | undefined };

export interface DialectRepositoryOptions<
  TTable extends Table,
  TIdColumn extends Column,
  TColumn extends Column,
> {
  idColumn: TIdColumn & TableColumn<NoInfer<TTable>>;
  idKey?: keyof TTable["_"]["columns"] | undefined;
  /** Optional `created_at` column stamped on insert when omitted and auto-excluded from upsert updates. */
  createdAtColumn?: (TColumn & TableColumn<NoInfer<TTable>>) | undefined;
  /** Optional `updated_at` column automatically stamped on insert, update & upsert when omitted. */
  updatedAtColumn?: (TColumn & TableColumn<NoInfer<TTable>>) | undefined;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: (TColumn & TableColumn<NoInfer<TTable>>) | undefined;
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
  scope(where: SQL): this;
  withDeleted(): this;
  onlyDeleted(): this;
  softDeleteWhere(where: SQL): MaybePromise<number, TMode>;
  restoreWhere(where: SQL): MaybePromise<number, TMode>;
  forceDeleteById(id: TId): MaybePromise<boolean, TMode>;
  sole(where?: SQL): MaybePromise<InferSelectModel<TTable>, TMode>;
  pluck<C extends TableColumn<TTable>>(
    column: C,
    where?: SQL,
  ): MaybePromise<GetColumnData<C>[], TMode>;
  value<C extends TableColumn<TTable>>(
    column: C,
    where?: SQL,
  ): MaybePromise<GetColumnData<C> | null, TMode>;
  findByIdsOrThrow(
    ids: readonly TId[],
    options?: DialectReadOptions,
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  doesntExist(where: SQL): MaybePromise<boolean, TMode>;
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
    orderBy: readonly CursorSpec<TTable>[];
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
    options: RepositoryUpdateOptions<TTable, TColumn> & { returning: true },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  updateMany(
    options: RepositoryUpdateOptions<TTable, TColumn> & { returning?: false | undefined },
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
  findByIds<TTable extends TTableBase, C extends TableColumn<TTable>>(
    table: TTable,
    idColumn: C,
    ids: readonly NoInfer<C["_"]["data"]>[],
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
  deleteByIds<TTable extends TTableBase, C extends TableColumn<TTable>>(
    table: TTable,
    idColumn: C,
    ids: readonly NoInfer<C["_"]["data"]>[],
    options?: { where?: SQL | undefined; chunkSize?: number | undefined },
  ): MaybePromise<number, TMode>;
  deleteWhere<TTable extends TTableBase>(table: TTable, where: SQL): MaybePromise<number, TMode>;
}
