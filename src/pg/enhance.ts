import type { Column, InferInsertModel, InferSelectModel, SQL } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { CursorPage } from "../core/pagination.js";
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
  type PgBatchInsertOptions,
  type PgCursorPaginateOptions,
  type PgFindManyOptions,
  type PgUpdateManyBaseOptions,
  type PgUpsertOptions,
} from "./queries.js";
import { createPgRepository, type PgRepository, type PgRepositoryOptions } from "./repository.js";
import type { PgExecutor, PgTransactionHandle } from "./types.js";

export interface EnhancedPgDb<TDb extends PgExecutor = PgExecutor> {
  /** Untouched native Drizzle PostgreSQL instance (zero Proxy / zero prototype mutation). */
  readonly db: TDb;
  /** Rebinds the helper facade to an active Drizzle transaction handle. */
  withTx<TTx extends PgExecutor>(tx: TTx): EnhancedPgDb<TTx>;
  /** Creates a typed repository bound to this database handle. */
  repo<TTable extends PgTable, TIdColumn extends IndexColumn & PgColumn>(
    table: TTable,
    options: PgRepositoryOptions<TTable, TIdColumn>,
  ): PgRepository<TTable, TIdColumn["_"]["data"]>;
  count<TTable extends PgTable>(table: TTable, where?: SQL): Promise<number>;
  exists<TTable extends PgTable>(table: TTable, where: SQL): Promise<boolean>;
  findMany<TTable extends PgTable>(
    options: PgFindManyOptions<TTable>,
  ): Promise<InferSelectModel<TTable>[]>;
  findByIds<TTable extends PgTable, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL; chunkSize?: number },
  ): Promise<InferSelectModel<TTable>[]>;
  findManyAndCount<TTable extends PgTable>(
    options: PgFindManyOptions<TTable>,
  ): Promise<{ items: InferSelectModel<TTable>[]; total: number }>;
  cursorPaginate<TTable extends PgTable>(
    options: PgCursorPaginateOptions<TTable>,
  ): Promise<CursorPage<InferSelectModel<TTable>>>;
  batchInsert<TTable extends PgTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options?: PgBatchInsertOptions,
  ): Promise<{ insertedChunks: number; totalRows: number }>;
  upsert<TTable extends PgTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: PgUpsertOptions<TTable> & { returning: false },
  ): Promise<number>;
  upsert<TTable extends PgTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[],
    options: PgUpsertOptions<TTable> & { returning?: true },
  ): Promise<InferSelectModel<TTable>[]>;
  updateMany<TTable extends PgTable>(
    table: TTable,
    options: PgUpdateManyBaseOptions<TTable> & { returning: true },
  ): Promise<InferSelectModel<TTable>[]>;
  updateMany<TTable extends PgTable>(
    table: TTable,
    options: PgUpdateManyBaseOptions<TTable> & { returning?: false },
  ): Promise<number>;
  deleteByIds<TTable extends PgTable, TId>(
    table: TTable,
    idColumn: Column,
    ids: readonly TId[],
    options?: { where?: SQL; chunkSize?: number },
  ): Promise<number>;
  deleteWhere<TTable extends PgTable>(table: TTable, where: SQL): Promise<number>;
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
    withTx<TTx extends PgExecutor>(tx: TTx) {
      return enhancePg(tx);
    },
    repo(table, options) {
      return createPgRepository(db, table, options);
    },
    count(table, where) {
      return pgCountRows(db, table, where);
    },
    exists(table, where) {
      return pgExistsRow(db, table, where);
    },
    findMany(options) {
      return pgFindMany(db, options);
    },
    findByIds(table, idColumn, ids, options) {
      return pgFindByIds(db, table, idColumn, ids, options);
    },
    findManyAndCount(options) {
      return pgFindManyAndCount(db, options);
    },
    cursorPaginate(options) {
      return pgCursorPaginate(db, options);
    },
    batchInsert(table, rows, options) {
      return pgBatchInsert(db, table, rows, options);
    },
    upsert(table, rows, options) {
      return pgUpsert(db, table, rows, options as never) as Promise<never>;
    },
    updateMany(table, options) {
      return pgUpdateMany(db, table, options as never) as Promise<never>;
    },
    deleteByIds(table, idColumn, ids, options) {
      return pgDeleteByIds(db, table, idColumn, ids, options);
    },
    deleteWhere(table, where) {
      return pgDeleteWhere(db, table, where);
    },
    withAdvisoryLock(lockKey, fn) {
      return pgWithAdvisoryLock(db, lockKey, fn);
    },
    tryWithAdvisoryLock(lockKey, fn) {
      return pgTryWithAdvisoryLock(db, lockKey, fn);
    },
  };
}
