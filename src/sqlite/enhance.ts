import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { WritePolicy, DialectEnhancedMethods } from "../internal/contracts.js";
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
  type SyncResult,
} from "./queries.js";
import {
  createSqliteRepository,
  type SqliteRepository,
  type SqliteRepositoryOptions,
} from "./repository.js";
import { runSync } from "./sync.js";

export interface EnhancedSqliteDb<
  TClient extends SqliteTransactionClient = SqliteTransactionClient,
> extends DialectEnhancedMethods<SQLiteTable, SQLiteColumn, IndexColumn, "sync"> {
  readonly client: TClient;
  /** Untouched native Drizzle SQLite instance (zero Proxy / zero prototype mutation). */
  readonly db: TClient["db"] & SqliteDatabaseHandle;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (db: EnhancedSqliteDb<TClient>) => SyncResult<T>): T;
  /** Creates a typed repository bound to this SQLite client. */
  repo<
    TTable extends SQLiteTable,
    TIdColumn extends IndexColumn & SQLiteColumn,
    const W extends WritePolicy<TTable> = {},
  >(
    table: TTable,
    options: SqliteRepositoryOptions<TTable, TIdColumn> & { writable?: W | undefined },
  ): SqliteRepository<TTable, TIdColumn["_"]["data"], W>;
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
    inTransaction: (fn) => client.transaction(() => runSync(fn, facade)),
    repo: (table, options) => createSqliteRepository(client, table, options),
    count: (table, where) => sqliteCountRows(client.db, table, where),
    exists: (table, where) => sqliteExistsRow(client.db, table, where),
    findMany: (options) => sqliteFindMany(client.db, options),
    findByIds: (table, idColumn, ids, options) =>
      sqliteFindByIds(client.db, table, idColumn, ids, options),
    findManyAndCount: (options) => sqliteFindManyAndCount(client.db, options),
    cursorPaginate: (options) => sqliteCursorPaginate(client.db, options),
    batchInsert: (table, rows, options) => sqliteBatchInsert(client, table, rows, options),
    upsert: (table, rows, options) => sqliteUpsert(client, table, rows, options as never) as never,
    updateMany: (table, options) => sqliteUpdateMany(client, table, options as never) as never,
    deleteByIds: (table, idColumn, ids, options) =>
      sqliteDeleteByIds(client, table, idColumn, ids, options),
    deleteWhere: (table, where) => sqliteDeleteWhere(client.db, table, where),
  };
  return facade;
}
