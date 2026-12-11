import { eq, type InferInsertModel, type InferSelectModel, type SQL } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Simplify } from "type-fest";
import {
  applyRepoExtensions,
  createRepoHelpers,
  requireFound,
  type DialectReadOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../core/_internal.js";
import { buildOffsetPage } from "../core/pagination.js";
import { extractAffectedRowCount } from "../sql/utils.js";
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
  type SqliteDatabaseHandle,
  type SqliteTransactionClient,
  type SqliteUpsertOptions,
} from "./queries.js";

export type SqliteReadOptions = DialectReadOptions;
export type SqliteRepositoryOptions<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
> = DialectRepositoryOptions<TTable, TIdColumn, SQLiteColumn>;

export interface SqliteRepository<
  TTable extends SQLiteTable,
  TId = string,
> extends DialectRepositoryMethods<TTable, TId, SQLiteColumn, IndexColumn, "sync"> {
  readonly client: SqliteTransactionClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (repo: this) => T): T;
  /** Extends the repository with custom domain methods (supports chaining). */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Simplify<this & TExtra>;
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

  const h = createRepoHelpers(
    table,
    options,
    () => new Date().toISOString(),
    "createSqliteRepository",
  );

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
      findById(id, readOpts) {
        return base.findOne(eq(options.idColumn, id), readOpts);
      },
      findByIdOrThrow(id, readOpts) {
        return requireFound(
          base.findById(id, readOpts),
          readOpts?.message ?? `Record not found for id "${String(id)}"`,
        );
      },
      findByIds: (ids, readOpts) =>
        sqliteFindByIds(client.db, table, options.idColumn, ids, h.buildFindByIdsOpts(readOpts)),
      findOne(where, readOpts) {
        const condition = h.applySoftDeleteFilter(where, readOpts?.includeDeleted);
        const rows = client.db
          .select()
          .from(table as SQLiteTable)
          .where(condition)
          .limit(1)
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      findOneOrThrow: (where, readOpts) =>
        requireFound(base.findOne(where, readOpts), readOpts?.message ?? "Record not found"),
      findMany: (queryOpts = {}) => sqliteFindMany(client.db, h.buildFindManyOpts(queryOpts)),
      paginate(pageOpts) {
        const { page, pageSize, queryOpts } = h.buildPaginateOpts(pageOpts);
        const { items, total } = sqliteFindManyAndCount(client.db, queryOpts);
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate: (cursorOpts) =>
        sqliteCursorPaginate(client.db, h.buildCursorOpts(cursorOpts)),
      count: (where, readOpts) =>
        sqliteCountRows(client.db, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)),
      exists: (where, readOpts) =>
        sqliteExistsRow(
          client.db,
          table,
          h.applySoftDeleteFilter(where, readOpts?.includeDeleted)!,
        ),
      existsById: (id, readOpts) => base.exists(eq(options.idColumn, id), readOpts),
      insert(row) {
        const rows = client.db
          .insert(table)
          .values(h.stampInsert(row as Record<string, unknown>) as never)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0]!;
      },
      batchInsert: (rows, batchOpts) =>
        sqliteBatchInsert(client, table, h.stampInsertRows(rows), batchOpts),
      upsert(
        rows: readonly TInsert[],
        upsertOpts: Partial<SqliteUpsertOptions<TTable>> & { returning?: boolean | undefined } = {},
      ): never {
        return sqliteUpsert(
          client,
          table,
          h.stampInsertRows(rows),
          h.buildUpsertOpts(upsertOpts) as never,
        ) as never;
      },
      upsertOne: (row, upsertOpts = {}) =>
        base.upsert([row], { ...upsertOpts, returning: true })[0]!,
      updateById(id, patch, readOpts) {
        const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) return base.findById(id, readOpts);
        const condition = h.applySoftDeleteFilter(
          eq(options.idColumn, id),
          readOpts?.includeDeleted,
        );
        const rows = client.db
          .update(table)
          .set(stamped as never)
          .where(condition)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      updateByIdOrThrow: (id, patch, readOpts) =>
        requireFound(
          base.updateById(id, patch, readOpts),
          readOpts?.message ?? `Record not found for id "${String(id)}"`,
        ),
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number | undefined;
        orderBy?: SQL | SQLiteColumn | readonly (SQL | SQLiteColumn)[] | undefined;
        includeDeleted?: boolean | undefined;
        returning?: boolean | undefined;
      }): never {
        return sqliteUpdateMany(
          client,
          table,
          h.buildUpdateManyOpts(updateOpts as never) as never,
        ) as never;
      },
      deleteById(id) {
        return (
          extractAffectedRowCount(client.db.delete(table).where(eq(options.idColumn, id)).run()) > 0
        );
      },
      deleteByIds(ids, delOpts) {
        return sqliteDeleteByIds(client, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where) {
        return sqliteDeleteWhere(client.db, table, where);
      },
      softDeleteById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "softDelete");
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      restoreById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "restore");
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    return applyRepoExtensions<SqliteRepository<TTable, TId>, TExtra>(base, extensions);
  }

  return buildRepo([]);
}
