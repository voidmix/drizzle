import {
  eq,
  isNotNull,
  isNull,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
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
  sqliteBatchInsert,
  sqliteCountRows,
  sqliteCursorPaginate,
  sqliteDeleteByIds,
  sqliteDeleteWhere,
  sqliteExistsRow,
  sqliteFindByIds,
  sqliteFindMany,
  sqliteFindManyAndCount,
  sqliteUpdateMany,
  sqliteUpsert,
  type SqliteBatchInsertOptions,
  type SqliteFindManyOptions,
  type SqliteUpdateManyBaseOptions,
  type SqliteUpsertOptions,
} from "./queries.js";
import type { SqliteDatabaseHandle, SqliteTransactionClient } from "./types.js";

export interface SqliteReadOptions {
  /** Include soft-deleted rows when `deletedAtColumn` is configured (default: false). */
  includeDeleted?: boolean;
}

export interface SqliteRepositoryOptions<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
> {
  idColumn: TIdColumn;
  idKey?: keyof TTable["_"]["columns"];
  /** Optional `created_at` column stamped on insert when omitted and auto-excluded from upsert updates. */
  createdAtColumn?: SQLiteColumn;
  /** Optional `updated_at` column automatically stamped on insert, update & upsert when omitted. */
  updatedAtColumn?: SQLiteColumn;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: SQLiteColumn;
  /** Clock provider for `createdAtColumn` / `updatedAtColumn` / `deletedAtColumn` (default: `() => new Date().toISOString()`). */
  now?: () => Date | string | number;
}

export interface SqliteRepository<TTable extends SQLiteTable, TId = string> {
  readonly client: SqliteTransactionClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (repo: this) => T): T;
  /** Extends the repository with custom domain methods (supports chaining). */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Simplify<this & TExtra>;
  findById(id: TId, options?: SqliteReadOptions): InferSelectModel<TTable> | null;
  findByIdOrThrow(
    id: TId,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  findByIds(
    ids: readonly TId[],
    options?: SqliteReadOptions & { chunkSize?: number },
  ): InferSelectModel<TTable>[];
  findOne(where: SQL, options?: SqliteReadOptions): InferSelectModel<TTable> | null;
  findOneOrThrow(
    where: SQL,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  findMany(
    options?: Omit<SqliteFindManyOptions<TTable>, "table"> & SqliteReadOptions,
  ): InferSelectModel<TTable>[];
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: SqliteFindManyOptions<TTable>["orderBy"];
    includeDeleted?: boolean;
  }): OffsetPage<InferSelectModel<TTable>>;
  cursorPaginate(options: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null;
    limit?: number;
    where?: SQL;
    includeDeleted?: boolean;
  }): CursorPage<InferSelectModel<TTable>>;
  count(where?: SQL, options?: SqliteReadOptions): number;
  exists(where: SQL, options?: SqliteReadOptions): boolean;
  existsById(id: TId, options?: SqliteReadOptions): boolean;
  insert(row: InferInsertModel<TTable>): InferSelectModel<TTable>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: SqliteBatchInsertOptions,
  ): { insertedChunks: number; totalRows: number };
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options: Partial<SqliteUpsertOptions<TTable>> & { returning: false },
  ): number;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<SqliteUpsertOptions<TTable>> & { returning?: true },
  ): InferSelectModel<TTable>[];
  upsertOne(
    row: InferInsertModel<TTable>,
    options?: Partial<Omit<SqliteUpsertOptions<TTable>, "chunkSize">>,
  ): InferSelectModel<TTable>;
  updateById(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: SqliteReadOptions,
  ): InferSelectModel<TTable> | null;
  updateByIdOrThrow(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  updateMany(
    options: Omit<SqliteUpdateManyBaseOptions<TTable>, "idColumn"> &
      SqliteReadOptions & { returning: true },
  ): InferSelectModel<TTable>[];
  updateMany(
    options: Omit<SqliteUpdateManyBaseOptions<TTable>, "idColumn"> &
      SqliteReadOptions & { returning?: false },
  ): number;
  deleteById(id: TId): boolean;
  deleteByIds(ids: readonly TId[], options?: { chunkSize?: number }): number;
  deleteWhere(where: SQL): number;
  softDeleteById(id: TId): InferSelectModel<TTable> | null;
  restoreById(id: TId): InferSelectModel<TTable> | null;
}

export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn>,
): SqliteRepository<TTable, TIdColumn["_"]["data"]> {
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
  const getNow = options.now ?? (() => new Date().toISOString());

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
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
  ): SqliteRepository<TTable, TId> & TExtra {
    const base: SqliteRepository<TTable, TId> = {
      client,
      db: client.db,
      table,
      inTransaction<T>(fn: (repo: typeof this) => T): T {
        return client.transaction(() => fn(this));
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>([
          ...extensions,
          factory as (base: never) => Record<string, unknown>,
        ]) as unknown as typeof this & TNext;
      },
      findById(id: TId, readOpts?: SqliteReadOptions): TSelect | null {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = client.db
          .select()
          .from(table as SQLiteTable)
          .where(condition)
          .limit(1)
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      findByIdOrThrow(id: TId, readOpts?: SqliteReadOptions & { message?: string }): TSelect {
        const found = base.findById(id, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return found;
      },
      findByIds(ids: readonly TId[], readOpts?: SqliteReadOptions & { chunkSize?: number }) {
        const softFilter = applySoftDeleteFilter(undefined, readOpts?.includeDeleted);
        return sqliteFindByIds(client.db, table, options.idColumn, ids, {
          ...(softFilter ? { where: softFilter } : {}),
          ...(readOpts?.chunkSize !== undefined ? { chunkSize: readOpts.chunkSize } : {}),
        });
      },
      findOne(where: SQL, readOpts?: SqliteReadOptions): TSelect | null {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted);
        const rows = client.db
          .select()
          .from(table as SQLiteTable)
          .where(condition)
          .limit(1)
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      findOneOrThrow(where: SQL, readOpts?: SqliteReadOptions & { message?: string }): TSelect {
        const found = base.findOne(where, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? "Record not found");
        }
        return found;
      },
      findMany(queryOpts = {}): TSelect[] {
        const { includeDeleted, where, ...rest } = queryOpts;
        const effectiveWhere = applySoftDeleteFilter(where, includeDeleted);
        return sqliteFindMany(client.db, {
          table,
          ...rest,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      paginate(pageOpts): OffsetPage<TSelect> {
        const page = Math.max(1, Math.floor(pageOpts.page));
        const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
        const effectiveWhere = applySoftDeleteFilter(pageOpts.where, pageOpts.includeDeleted);
        const { items, total } = sqliteFindManyAndCount(client.db, {
          table,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
          ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        });
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate(cursorOpts): CursorPage<TSelect> {
        const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
        return sqliteCursorPaginate(client.db, {
          table,
          orderBy: cursorOpts.orderBy,
          ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
          ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      count(where?: SQL, readOpts?: SqliteReadOptions): number {
        return sqliteCountRows(
          client.db,
          table,
          applySoftDeleteFilter(where, readOpts?.includeDeleted),
        );
      },
      exists(where: SQL, readOpts?: SqliteReadOptions): boolean {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted)!;
        return sqliteExistsRow(client.db, table, condition);
      },
      existsById(id: TId, readOpts?: SqliteReadOptions): boolean {
        const condition = applySoftDeleteFilter(
          eq(options.idColumn, id),
          readOpts?.includeDeleted,
        )!;
        return sqliteExistsRow(client.db, table, condition);
      },
      insert(row: TInsert): TSelect {
        const stamped = stampInsertTimestamps(row as Record<string, unknown>);
        const rows = client.db
          .insert(table)
          .values(stamped as never)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0]!;
      },
      batchInsert(rows, batchOpts) {
        const stampedRows =
          createdAtKey || updatedAtKey
            ? rows.map((row) => stampInsertTimestamps(row as Record<string, unknown>) as TInsert)
            : rows;
        return sqliteBatchInsert(client, table, stampedRows, batchOpts);
      },
      upsert(
        rows: readonly TInsert[],
        upsertOpts: Partial<SqliteUpsertOptions<TTable>> & { returning?: boolean } = {},
      ): never {
        const stampedRows =
          createdAtKey || updatedAtKey
            ? rows.map((row) => stampInsertTimestamps(row as Record<string, unknown>) as TInsert)
            : rows;
        return sqliteUpsert(client, table, stampedRows, {
          target: upsertOpts.target ?? options.idColumn,
          excludeFromUpdate: upsertOpts.excludeFromUpdate ?? defaultUpsertExclude,
          ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
          ...(upsertOpts.returning === false
            ? { returning: false as const }
            : { returning: true as const }),
        } as never) as never;
      },
      upsertOne(
        row: TInsert,
        upsertOpts: Partial<Omit<SqliteUpsertOptions<TTable>, "chunkSize">> = {},
      ): TSelect {
        const rows = base.upsert([row], { ...upsertOpts, returning: true });
        return rows[0]!;
      },
      updateById(id: TId, patch: Partial<TInsert>, readOpts?: SqliteReadOptions): TSelect | null {
        const stamped = stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) {
          return base.findById(id, readOpts);
        }
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = client.db
          .update(table)
          .set(stamped as never)
          .where(condition)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      updateByIdOrThrow(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: SqliteReadOptions & { message?: string },
      ): TSelect {
        const updated = base.updateById(id, patch, readOpts);
        if (!updated) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return updated;
      },
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number;
        orderBy?: SQL | SQLiteColumn | readonly (SQL | SQLiteColumn)[];
        includeDeleted?: boolean;
        returning?: boolean;
      }): never {
        const effectiveWhere = applySoftDeleteFilter(updateOpts.where, updateOpts.includeDeleted)!;
        const stampedSet = stampUpdatedAt(updateOpts.set as Record<string, unknown>);
        return sqliteUpdateMany(client, table, {
          where: effectiveWhere,
          set: stampedSet,
          idColumn: options.idColumn,
          ...(updateOpts.limit !== undefined ? { limit: updateOpts.limit } : {}),
          ...(updateOpts.orderBy ? { orderBy: updateOpts.orderBy } : {}),
          ...(updateOpts.returning ? { returning: true as const } : { returning: false as const }),
        } as never) as never;
      },
      deleteById(id: TId): boolean {
        const count = extractAffectedRowCount(
          client.db.delete(table).where(eq(options.idColumn, id)).run(),
        );
        return count > 0;
      },
      deleteByIds(ids: readonly TId[], delOpts?: { chunkSize?: number }): number {
        return sqliteDeleteByIds(client, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where: SQL): number {
        return sqliteDeleteWhere(client.db, table, where);
      },
      softDeleteById(id: TId): TSelect | null {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "softDeleteById requires `deletedAtColumn` to be configured on createSqliteRepository.",
          );
        }
        const nowVal = getNow();
        const patch: Record<string, unknown> = { [deletedAtKey]: nowVal };
        if (updatedAtKey) patch[updatedAtKey as string] = nowVal;
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNull(options.deletedAtColumn)))
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      restoreById(id: TId): TSelect | null {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "restoreById requires `deletedAtColumn` to be configured on createSqliteRepository.",
          );
        }
        const patch: Record<string, unknown> = { [deletedAtKey]: null };
        if (updatedAtKey) patch[updatedAtKey as string] = getNow();
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNotNull(options.deletedAtColumn)))
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    let combined = base as SqliteRepository<TTable, TId> & Record<string, unknown>;
    for (const ext of extensions) {
      const extra = ext(combined as never);
      combined = Object.assign(combined, extra);
    }
    return combined as SqliteRepository<TTable, TId> & TExtra;
  }

  return buildRepo([]);
}
