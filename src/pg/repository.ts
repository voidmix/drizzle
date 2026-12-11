import {
  eq,
  isNotNull,
  isNull,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Simplify } from "type-fest";
import { DbNotFoundError } from "../core/errors.js";
import {
  buildOffsetPage,
  clampLimit,
  type CursorPage,
  type OffsetPage,
} from "../core/pagination.js";
import { extractAffectedRowCount } from "../core/rows.js";
import { resolveTableColumnKey } from "../sql/columns.js";
import { whereAll } from "../sql/conditions.js";
import type { KeysetColumnSpec } from "../sql/cursor.js";
import {
  pgBatchInsert,
  pgCountRows,
  pgCursorPaginate,
  pgDeleteByIds,
  pgDeleteWhere,
  pgExistsRow,
  pgFindByIds,
  pgFindMany,
  pgFindManyAndCount,
  pgUpdateMany,
  pgUpsert,
  type PgBatchInsertOptions,
  type PgFindManyOptions,
  type PgUpdateManyBaseOptions,
  type PgUpsertOptions,
} from "./queries.js";
import type { PgExecutor } from "./types.js";

export interface PgReadOptions {
  /** Include soft-deleted rows when `deletedAtColumn` is configured (default: false). */
  includeDeleted?: boolean;
}

export interface PgRepositoryOptions<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
> {
  idColumn: TIdColumn;
  idKey?: keyof TTable["_"]["columns"];
  /** Optional `created_at` column stamped on insert when omitted and auto-excluded from upsert updates. */
  createdAtColumn?: PgColumn;
  /** Optional `updated_at` column automatically stamped on insert, update & upsert when omitted. */
  updatedAtColumn?: PgColumn;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: PgColumn;
  /** Clock provider for `createdAtColumn` / `updatedAtColumn` / `deletedAtColumn` (default: `() => new Date()`). */
  now?: () => Date | string | number;
}

export interface PgRepository<TTable extends PgTable, TId = string> {
  readonly db: PgExecutor;
  readonly table: TTable;
  /** Returns a repository handle bound to the given Drizzle transaction. */
  withTx(tx: PgExecutor): this;
  /** Extends the repository with custom domain methods that preserve chaining & `withTx()`. */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Simplify<this & TExtra>;
  findById(id: TId, options?: PgReadOptions): Promise<InferSelectModel<TTable> | null>;
  findByIdOrThrow(
    id: TId,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  findByIds(
    ids: readonly TId[],
    options?: PgReadOptions & { chunkSize?: number },
  ): Promise<InferSelectModel<TTable>[]>;
  findOne(where: SQL, options?: PgReadOptions): Promise<InferSelectModel<TTable> | null>;
  findOneOrThrow(
    where: SQL,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  findMany(
    options?: Omit<PgFindManyOptions<TTable>, "table"> & PgReadOptions,
  ): Promise<InferSelectModel<TTable>[]>;
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: PgFindManyOptions<TTable>["orderBy"];
    includeDeleted?: boolean;
  }): Promise<OffsetPage<InferSelectModel<TTable>>>;
  cursorPaginate(options: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null;
    limit?: number;
    where?: SQL;
    includeDeleted?: boolean;
  }): Promise<CursorPage<InferSelectModel<TTable>>>;
  count(where?: SQL, options?: PgReadOptions): Promise<number>;
  exists(where: SQL, options?: PgReadOptions): Promise<boolean>;
  existsById(id: TId, options?: PgReadOptions): Promise<boolean>;
  insert(row: InferInsertModel<TTable>): Promise<InferSelectModel<TTable>>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: PgBatchInsertOptions,
  ): Promise<{ insertedChunks: number; totalRows: number }>;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options: Partial<PgUpsertOptions<TTable>> & { returning: false },
  ): Promise<number>;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<PgUpsertOptions<TTable>> & { returning?: true },
  ): Promise<InferSelectModel<TTable>[]>;
  upsertOne(
    row: InferInsertModel<TTable>,
    options?: Partial<Omit<PgUpsertOptions<TTable>, "chunkSize">>,
  ): Promise<InferSelectModel<TTable>>;
  updateById(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: PgReadOptions,
  ): Promise<InferSelectModel<TTable> | null>;
  updateByIdOrThrow(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  updateMany(
    options: Omit<PgUpdateManyBaseOptions<TTable>, "idColumn"> &
      PgReadOptions & { returning: true },
  ): Promise<InferSelectModel<TTable>[]>;
  updateMany(
    options: Omit<PgUpdateManyBaseOptions<TTable>, "idColumn"> &
      PgReadOptions & { returning?: false },
  ): Promise<number>;
  deleteById(id: TId): Promise<boolean>;
  deleteByIds(ids: readonly TId[], options?: { chunkSize?: number }): Promise<number>;
  deleteWhere(where: SQL): Promise<number>;
  softDeleteById(id: TId): Promise<InferSelectModel<TTable> | null>;
  restoreById(id: TId): Promise<InferSelectModel<TTable> | null>;
}

export function createPgRepository<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
>(
  db: PgExecutor,
  table: TTable,
  options: PgRepositoryOptions<TTable, TIdColumn>,
): PgRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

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

  const stampInsertTimestamps = (row: Record<string, unknown>): Record<string, unknown> => {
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

  const stampUpdatedAt = (patch: Record<string, unknown>): Record<string, unknown> => {
    if (!updatedAtKey || (updatedAtKey as string) in patch) {
      return patch;
    }
    return { ...patch, [updatedAtKey]: getNow() };
  };

  function buildRepo<TExtra extends Record<string, unknown>>(
    executor: PgExecutor,
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
  ): PgRepository<TTable, TId> & TExtra {
    const base: PgRepository<TTable, TId> = {
      db: executor,
      table,
      withTx(tx: PgExecutor) {
        return buildRepo<TExtra>(tx, extensions) as unknown as typeof this;
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>(executor, [
          ...extensions,
          factory as (base: never) => Record<string, unknown>,
        ]) as unknown as typeof this & TNext;
      },
      async findById(id: TId, readOpts?: PgReadOptions): Promise<TSelect | null> {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = (await executor
          .select()
          .from(table as PgTable)
          .where(condition)
          .limit(1)) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async findByIdOrThrow(
        id: TId,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const found = await base.findById(id, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return found;
      },
      findByIds(ids: readonly TId[], readOpts?: PgReadOptions & { chunkSize?: number }) {
        const softFilter = applySoftDeleteFilter(undefined, readOpts?.includeDeleted);
        return pgFindByIds(executor, table, options.idColumn, ids, {
          ...(softFilter ? { where: softFilter } : {}),
          ...(readOpts?.chunkSize !== undefined ? { chunkSize: readOpts.chunkSize } : {}),
        });
      },
      async findOne(where: SQL, readOpts?: PgReadOptions): Promise<TSelect | null> {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted);
        const rows = (await executor
          .select()
          .from(table as PgTable)
          .where(condition)
          .limit(1)) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async findOneOrThrow(
        where: SQL,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const found = await base.findOne(where, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? "Record not found");
        }
        return found;
      },
      async findMany(queryOpts = {}): Promise<TSelect[]> {
        const { includeDeleted, where, ...rest } = queryOpts;
        const effectiveWhere = applySoftDeleteFilter(where, includeDeleted);
        return pgFindMany(executor, {
          table,
          ...rest,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      async paginate(pageOpts): Promise<OffsetPage<TSelect>> {
        const page = Math.max(1, Math.floor(pageOpts.page));
        const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
        const effectiveWhere = applySoftDeleteFilter(pageOpts.where, pageOpts.includeDeleted);
        const { items, total } = await pgFindManyAndCount(executor, {
          table,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
          ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        });
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate(cursorOpts): Promise<CursorPage<TSelect>> {
        const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
        return pgCursorPaginate(executor, {
          table,
          orderBy: cursorOpts.orderBy,
          ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
          ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      count(where?: SQL, readOpts?: PgReadOptions) {
        return pgCountRows(executor, table, applySoftDeleteFilter(where, readOpts?.includeDeleted));
      },
      exists(where: SQL, readOpts?: PgReadOptions) {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted)!;
        return pgExistsRow(executor, table, condition);
      },
      existsById(id: TId, readOpts?: PgReadOptions) {
        const condition = applySoftDeleteFilter(
          eq(options.idColumn, id),
          readOpts?.includeDeleted,
        )!;
        return pgExistsRow(executor, table, condition);
      },
      async insert(row: TInsert): Promise<TSelect> {
        const stamped = stampInsertTimestamps(row as Record<string, unknown>);
        const rows = (await executor
          .insert(table)
          .values(stamped as never)
          .returning()) as unknown as TSelect[];
        return rows[0]!;
      },
      batchInsert(rows, batchOpts) {
        const stampedRows =
          createdAtKey || updatedAtKey
            ? rows.map((row) => stampInsertTimestamps(row as Record<string, unknown>) as TInsert)
            : rows;
        return pgBatchInsert(executor, table, stampedRows, batchOpts);
      },
      upsert(
        rows: readonly TInsert[],
        upsertOpts: Partial<PgUpsertOptions<TTable>> & { returning?: boolean } = {},
      ): Promise<never> {
        const stampedRows =
          createdAtKey || updatedAtKey
            ? rows.map((row) => stampInsertTimestamps(row as Record<string, unknown>) as TInsert)
            : rows;
        return pgUpsert(executor, table, stampedRows, {
          target: upsertOpts.target ?? options.idColumn,
          excludeFromUpdate: upsertOpts.excludeFromUpdate ?? defaultUpsertExclude,
          ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
          ...(upsertOpts.returning === false
            ? { returning: false as const }
            : { returning: true as const }),
        } as never) as Promise<never>;
      },
      async upsertOne(
        row: TInsert,
        upsertOpts: Partial<Omit<PgUpsertOptions<TTable>, "chunkSize">> = {},
      ): Promise<TSelect> {
        const rows = await base.upsert([row], { ...upsertOpts, returning: true });
        return rows[0]!;
      },
      async updateById(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: PgReadOptions,
      ): Promise<TSelect | null> {
        const stamped = stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) {
          return base.findById(id, readOpts);
        }
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = (await executor
          .update(table)
          .set(stamped as never)
          .where(condition)
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async updateByIdOrThrow(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const updated = await base.updateById(id, patch, readOpts);
        if (!updated) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return updated;
      },
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number;
        orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[];
        includeDeleted?: boolean;
        returning?: boolean;
      }): Promise<never> {
        const effectiveWhere = applySoftDeleteFilter(updateOpts.where, updateOpts.includeDeleted)!;
        const stampedSet = stampUpdatedAt(updateOpts.set as Record<string, unknown>);
        return pgUpdateMany(executor, table, {
          where: effectiveWhere,
          set: stampedSet,
          idColumn: options.idColumn,
          ...(updateOpts.limit !== undefined ? { limit: updateOpts.limit } : {}),
          ...(updateOpts.orderBy ? { orderBy: updateOpts.orderBy } : {}),
          ...(updateOpts.returning ? { returning: true as const } : { returning: false as const }),
        } as never) as Promise<never>;
      },
      async deleteById(id: TId): Promise<boolean> {
        const count = extractAffectedRowCount(
          await executor.delete(table).where(eq(options.idColumn, id)),
        );
        return count > 0;
      },
      deleteByIds(ids: readonly TId[], delOpts?: { chunkSize?: number }) {
        return pgDeleteByIds(executor, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where: SQL) {
        return pgDeleteWhere(executor, table, where);
      },
      async softDeleteById(id: TId): Promise<TSelect | null> {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "softDeleteById requires `deletedAtColumn` to be configured on createPgRepository.",
          );
        }
        const nowVal = getNow();
        const patch: Record<string, unknown> = { [deletedAtKey]: nowVal };
        if (updatedAtKey) patch[updatedAtKey as string] = nowVal;
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNull(options.deletedAtColumn)))
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async restoreById(id: TId): Promise<TSelect | null> {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "restoreById requires `deletedAtColumn` to be configured on createPgRepository.",
          );
        }
        const patch: Record<string, unknown> = { [deletedAtKey]: null };
        if (updatedAtKey) patch[updatedAtKey as string] = getNow();
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNotNull(options.deletedAtColumn)))
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    let combined = base as PgRepository<TTable, TId> & Record<string, unknown>;
    for (const ext of extensions) {
      const extra = ext(combined as never);
      combined = Object.assign(combined, extra);
    }
    return combined as PgRepository<TTable, TId> & TExtra;
  }

  return buildRepo(db, []);
}
