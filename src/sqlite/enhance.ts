import type { Column, InferInsertModel, InferSelectModel, SQL } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { CursorPage } from "../core/pagination.js";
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
  type SqliteCursorPaginateOptions,
  type SqliteFindManyOptions,
  type SqliteUpdateManyBaseOptions,
  type SqliteUpsertOptions,
} from "./queries.js";
import {
  createSqliteRepository,
  type SqliteRepository,
  type SqliteRepositoryOptions,
} from "./repository.js";
import type { SqliteDatabaseHandle, SqliteTransactionClient } from "./types.js";

export interface EnhancedSqliteDb<
  TClient extends SqliteTransactionClient = SqliteTransactionClient,
> {
  readonly client: TClient;
  /** Untouched native Drizzle SQLite instance (zero Proxy / zero prototype mutation). */
  readonly db: TClient["db"] & SqliteDatabaseHandle;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (db: EnhancedSqliteDb<TClient>) => T): T;
  /** Creates a typed repository bound to this SQLite client. */
  repo<TTable extends SQLiteTable, TIdColumn extends IndexColumn & SQLiteColumn>(
    table: TTable,
    options: SqliteRepositoryOptions<TTable, TIdColumn>,
  ): SqliteRepository<TTable, TIdColumn["_"]["data"]>;
  count<TTable extends SQLiteTable>(table: TTable, where?: SQL): number;
  exists<TTable extends SQLiteTable>(table: TTable, where: SQL): boolean;
  findMany<TTable extends SQLiteTable>(
    options: SqliteFindManyOptions<TTable>,
  ): InferSelectModel<TTable>[];
  findByIds<TTable extends SQLiteTable, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL; chunkSize?: number },
  ): InferSelectModel<TTable>[];
  findManyAndCount<TTable extends SQLiteTable>(
    options: SqliteFindManyOptions<TTable>,
  ): { items: InferSelectModel<TTable>[]; total: number };
  cursorPaginate<TTable extends SQLiteTable>(
    options: SqliteCursorPaginateOptions<TTable>,
  ): CursorPage<InferSelectModel<TTable>>;
  batchInsert<TTable extends SQLiteTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options?: SqliteBatchInsertOptions,
  ): { insertedChunks: number; totalRows: number };
  upsert<TTable extends SQLiteTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: SqliteUpsertOptions<TTable> & { returning: false },
  ): number;
  upsert<TTable extends SQLiteTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: SqliteUpsertOptions<TTable> & { returning?: true },
  ): InferSelectModel<TTable>[];
  updateMany<TTable extends SQLiteTable>(
    table: TTable,
    options: SqliteUpdateManyBaseOptions<TTable> & { returning: true },
  ): InferSelectModel<TTable>[];
  updateMany<TTable extends SQLiteTable>(
    table: TTable,
    options: SqliteUpdateManyBaseOptions<TTable> & { returning?: false },
  ): number;
  deleteByIds<TTable extends SQLiteTable, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL; chunkSize?: number },
  ): number;
  deleteWhere<TTable extends SQLiteTable>(table: TTable, where: SQL): number;
}

/**
 * Wraps any synchronous SQLite transaction client in a zero-Proxy helper facade
 * with `.repo()`, bulk operations, and nested savepoint transactions.
 */
export function enhanceSqlite<TClient extends SqliteTransactionClient>(
  client: TClient,
): EnhancedSqliteDb<TClient> {
  const facade: EnhancedSqliteDb<TClient> = {
    client,
    db: client.db as TClient["db"] & SqliteDatabaseHandle,
    inTransaction<T>(fn: (db: EnhancedSqliteDb<TClient>) => T): T {
      return client.transaction(() => fn(facade));
    },
    repo(table, options) {
      return createSqliteRepository(client, table, options);
    },
    count(table, where) {
      return sqliteCountRows(client.db, table, where);
    },
    exists(table, where) {
      return sqliteExistsRow(client.db, table, where);
    },
    findMany(options) {
      return sqliteFindMany(client.db, options);
    },
    findByIds(table, idColumn, ids, options) {
      return sqliteFindByIds(client.db, table, idColumn, ids, options);
    },
    findManyAndCount(options) {
      return sqliteFindManyAndCount(client.db, options);
    },
    cursorPaginate(options) {
      return sqliteCursorPaginate(client.db, options);
    },
    batchInsert(table, rows, options) {
      return sqliteBatchInsert(client, table, rows, options);
    },
    upsert(table, rows, options) {
      return sqliteUpsert(client, table, rows, options as never) as never;
    },
    updateMany(table, options) {
      return sqliteUpdateMany(client, table, options as never) as never;
    },
    deleteByIds(table, idColumn, ids, options) {
      return sqliteDeleteByIds(client, table, idColumn, ids, options);
    },
    deleteWhere(table, where) {
      return sqliteDeleteWhere(client.db, table, where);
    },
  };
  return facade;
}
