import type {
  GetColumnData,
  Column,
  InferInsertModel,
  InferSelectModel,
  SQL,
  Table,
} from "drizzle-orm";
import type { Simplify } from "type-fest";
import type { CursorPage, OffsetPage } from "../core/pagination.js";
import type { KeysetColumnSpec } from "../sql/cursor.js";
import type { InferSqlValue } from "../sql/utils.js";
import type { CommitContext } from "./effects.js";
import type { WalkOptions, PruneOptions } from "./iteration.js";
import type { WindowOptions } from "./window.js";
export type Projection<S> = { [K in keyof S]: InferSqlValue<S[K]> };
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
  countAffected?: boolean | undefined;
  onConflictDoNothing?: boolean | undefined;
}

export interface DialectCursorPaginateOptions<TTable extends Table> {
  table: TTable;
  before?: string | null | undefined;
  after?: string | null | undefined;
  strict?: boolean | undefined;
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
  updateColumns?: readonly (keyof TTable["_"]["columns"])[] | undefined;
  updateMode?: "all" | "provided" | undefined;
  setWhere?: SQL | undefined;
  targetWhere?: SQL | undefined;
  skipUnchanged?: boolean | undefined;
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

export interface WritePolicy<T extends Table> {
  insert?: readonly (keyof InferInsertModel<T>)[];
  update?: readonly (keyof InferInsertModel<T>)[];
}
type Allowed<Row, Keys> = Keys extends readonly PropertyKey[]
  ? Simplify<Pick<Row, Extract<keyof Row, Keys[number]>>>
  : Row;
type VersionOptions = DialectReadOptions & { expectedVersion?: number | undefined };
export interface RepositoryObserver<T extends Table, Id> {
  beforeInsert?: (row: InferInsertModel<T>) => InferInsertModel<T>;
  afterInsert?: (row: InferSelectModel<T>, ctx: CommitContext) => void;
  afterSoftDelete?: (row: InferSelectModel<T>, ctx: CommitContext) => void;
  afterRestore?: (row: InferSelectModel<T>, ctx: CommitContext) => void;
  afterUpdate?: (row: InferSelectModel<T>, ctx: CommitContext) => void;
  afterDelete?: (id: Id, ctx: CommitContext) => void;
}
export interface DialectRepositoryOptions<
  TTable extends Table,
  TIdColumn extends Column,
  TColumn extends Column,
> {
  hooks?: RepositoryObserver<TTable, TIdColumn["_"]["data"]>;
  observers?: readonly RepositoryObserver<TTable, TIdColumn["_"]["data"]>[];
  writable?: WritePolicy<TTable> | undefined;
  versionColumn?:
    | (TableColumn<NoInfer<TTable>> & Column & { _: { data: number; notNull: true } })
    | undefined;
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
  W extends WritePolicy<TTable> = {},
  Create = Allowed<InferInsertModel<TTable>, W["insert"]>,
  Patch = Partial<Allowed<InferInsertModel<TTable>, W["update"]>>,
> {
  iterate(
    options?: WalkOptions,
  ): TMode extends "async"
    ? AsyncGenerator<InferSelectModel<TTable>[]>
    : Generator<InferSelectModel<TTable>[]>;
  lazyById(
    options?: WalkOptions,
  ): TMode extends "async"
    ? AsyncGenerator<InferSelectModel<TTable>>
    : Generator<InferSelectModel<TTable>>;
  chunkById(
    size: number,
    visit: (
      rows: InferSelectModel<TTable>[],
    ) => TMode extends "async" ? void | boolean | Promise<void | boolean> : undefined | boolean,
  ): MaybePromise<number, TMode>;
  eachById(
    visit: (
      row: InferSelectModel<TTable>,
    ) => TMode extends "async" ? void | boolean | Promise<void | boolean> : undefined | boolean,
    options?: WalkOptions,
  ): MaybePromise<number, TMode>;
  prune(options: PruneOptions): MaybePromise<{ matched: number; deleted: number }, TMode>;
  scope(where: SQL): this;
  withDeleted(): this;
  onlyDeleted(): this;
  softDeleteWhere(where: SQL): MaybePromise<number, TMode>;
  restoreWhere(where: SQL): MaybePromise<number, TMode>;
  incrementById(
    id: TId,
    column: TableColumn<TTable> & { _: { data: number } },
    by?: number,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  decrementById(
    id: TId,
    column: TableColumn<TTable> & { _: { data: number } },
    by?: number,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  touch(id: TId): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  forceDeleteById(id: TId): MaybePromise<boolean, TMode>;
  latest(
    column: TableColumn<TTable>,
    where?: SQL,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  oldest(
    column: TableColumn<TTable>,
    where?: SQL,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  aggregate<S extends Record<string, SQL>>(options: {
    select: S;
    where?: SQL;
  }): MaybePromise<{ [K in keyof S]: InferSqlValue<S[K]> }, TMode>;
  groupBy<S extends Record<string, SQL | TableColumn<TTable>>>(options: {
    by: readonly TableColumn<TTable>[];
    select: S;
    where?: SQL;
  }): MaybePromise<{ [K in keyof S]: InferSqlValue<S[K]> }[], TMode>;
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
  cursorPaginate(
    options: Omit<WindowOptions, "orderBy"> & {
      orderBy: readonly CursorSpec<TTable>[];
      cursor?: string | null | undefined;
      limit?: number | undefined;
      where?: SQL | undefined;
      includeDeleted?: boolean | undefined;
    },
  ): MaybePromise<CursorPage<InferSelectModel<TTable>>, TMode>;
  count(where?: SQL, options?: DialectReadOptions): MaybePromise<number, TMode>;
  exists(where: SQL, options?: DialectReadOptions): MaybePromise<boolean, TMode>;
  existsById(id: TId, options?: DialectReadOptions): MaybePromise<boolean, TMode>;
  replicate(id: TId, overrides: Partial<Create>): MaybePromise<InferSelectModel<TTable>, TMode>;
  insertOrIgnore(row: Create): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  findOrCreate<M extends Partial<Create>>(
    match: M,
    values: Omit<Create, keyof M>,
  ): MaybePromise<{ row: InferSelectModel<TTable>; created: boolean }, TMode>;
  firstOrCreate<M extends Partial<Create>>(
    match: M,
    values: Omit<Create, keyof M>,
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  updateOrCreate<M extends Partial<Create>>(
    match: M,
    values: Omit<Create, keyof M>,
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  batchUpdate(
    items: readonly { id: TId; set: Patch; expectedVersion?: number }[],
    /** Maximum rows per statement. Use 1 for strictly sequential writes. */
    options?: { chunkSize?: number | undefined },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  insert(row: Create): MaybePromise<InferSelectModel<TTable>, TMode>;
  batchInsert(
    rows: readonly Create[],
    options?: DialectBatchInsertOptions,
  ): MaybePromise<{ insertedChunks: number; totalRows: number; affectedRows?: number }, TMode>;
  upsert(
    rows: readonly Create[],
    options: Partial<DialectUpsertOptions<TTable, TIndexColumn>> & { returning: false },
  ): MaybePromise<number, TMode>;
  upsert(
    rows: readonly Create[],
    options?: Partial<DialectUpsertOptions<TTable, TIndexColumn>> & {
      returning?: true | undefined;
    },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  upsertOne(
    row: Create,
    options?: Partial<Omit<DialectUpsertOptions<TTable, TIndexColumn>, "chunkSize">>,
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  updateById(
    id: TId,
    patch: Patch,
    options?: VersionOptions,
  ): MaybePromise<InferSelectModel<TTable> | null, TMode>;
  updateByIdOrThrow(
    id: TId,
    patch: Patch,
    options?: VersionOptions & { message?: string | undefined },
  ): MaybePromise<InferSelectModel<TTable>, TMode>;
  updateMany(
    options: Omit<RepositoryUpdateOptions<TTable, TColumn>, "set"> & {
      set: Allowed<RepositoryUpdateOptions<TTable, TColumn>["set"], W["update"]>;
    } & { returning: true },
  ): MaybePromise<InferSelectModel<TTable>[], TMode>;
  updateMany(
    options: Omit<RepositoryUpdateOptions<TTable, TColumn>, "set"> & {
      set: Allowed<RepositoryUpdateOptions<TTable, TColumn>["set"], W["update"]>;
    } & { returning?: false | undefined },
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
  ): MaybePromise<{ insertedChunks: number; totalRows: number; affectedRows?: number }, TMode>;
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
