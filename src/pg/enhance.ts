import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { WritePolicy, DialectEnhancedMethods } from "../internal/contracts.js";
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
  pgTryWithAdvisoryLock,
  pgUpdateMany,
  pgUpsert,
  pgWithAdvisoryLock,
  type PgExecutor,
  type PgTransactionHandle,
} from "./queries.js";
import { createPgRepository, type PgRepository, type PgRepositoryOptions } from "./repository.js";

export interface EnhancedPgDb<TDb extends PgExecutor = PgExecutor> extends DialectEnhancedMethods<
  PgTable,
  PgColumn,
  IndexColumn,
  "async"
> {
  /** Untouched native Drizzle PostgreSQL instance (zero Proxy / zero prototype mutation). */
  readonly db: TDb;
  /** Rebinds the helper facade to an active Drizzle transaction handle. */
  withTx<TTx extends PgExecutor>(tx: TTx): EnhancedPgDb<TTx>;
  /** Creates a typed repository bound to this database handle. */
  repo<
    TTable extends PgTable,
    TIdColumn extends IndexColumn & PgColumn,
    const W extends WritePolicy<TTable> = {},
  >(
    table: TTable,
    options: PgRepositoryOptions<TTable, TIdColumn> & { writable?: W | undefined },
  ): PgRepository<TTable, TIdColumn["_"]["data"], W>;
  withAdvisoryLock<T>(lockKey: string, fn: (tx: PgTransactionHandle) => Promise<T>): Promise<T>;
  tryWithAdvisoryLock<T>(
    lockKey: string,
    fn: (tx: PgTransactionHandle) => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }>;
}

/**
 * Wraps any Drizzle v1 PostgreSQL instance (`postgres.js`, PGlite, `pg`, Neon, Hyperdrive, Bun SQL)
 * in a zero-Proxy, driver-agnostic helper facade with `.repo()`, bulk operations, and advisory locks.
 */
export function enhancePg<TDb extends PgExecutor>(db: TDb): EnhancedPgDb<TDb> {
  return {
    db,
    withTx: (tx) => enhancePg(tx),
    repo: (table, options) => createPgRepository(db, table, options),
    count: (table, where) => pgCountRows(db, table, where),
    exists: (table, where) => pgExistsRow(db, table, where),
    findMany: (options) => pgFindMany(db, options),
    findByIds: (table, idColumn, ids, options) => pgFindByIds(db, table, idColumn, ids, options),
    findManyAndCount: (options) => pgFindManyAndCount(db, options),
    cursorPaginate: (options) => pgCursorPaginate(db, options),
    batchInsert: (table, rows, options) => pgBatchInsert(db, table, rows, options),
    upsert: (table, rows, options) => pgUpsert(db, table, rows, options as never) as Promise<never>,
    updateMany: (table, options) => pgUpdateMany(db, table, options as never) as Promise<never>,
    deleteByIds: (table, idColumn, ids, options) =>
      pgDeleteByIds(db, table, idColumn, ids, options),
    deleteWhere: (table, where) => pgDeleteWhere(db, table, where),
    withAdvisoryLock: (lockKey, fn) => pgWithAdvisoryLock(db, lockKey, fn),
    tryWithAdvisoryLock: (lockKey, fn) => pgTryWithAdvisoryLock(db, lockKey, fn),
  };
}
