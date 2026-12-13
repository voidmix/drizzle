import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  type WritePolicy,
  type DialectReadOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../internal/contracts.js";
import type { Extended } from "../internal/extensions.js";
import type { createRepoHelpers } from "../internal/lifecycle.js";
import {
  type SqliteDatabaseHandle,
  type SqliteTransactionClient,
  type SyncResult,
} from "./queries.js";
export type SqliteReadOptions = DialectReadOptions;
export type SqliteRepositoryOptions<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
> = DialectRepositoryOptions<TTable, TIdColumn, SQLiteColumn>;

export interface SqliteRepository<
  TTable extends SQLiteTable,
  TId = string,
  W extends WritePolicy<TTable> = {},
> extends DialectRepositoryMethods<TTable, TId, SQLiteColumn, IndexColumn, "sync", W> {
  readonly client: SqliteTransactionClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (repo: this) => SyncResult<T>): T;
  /** Extends the repository with custom domain methods (supports chaining). */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Extended<this, TExtra>;
}

export interface RepoContext<T extends SQLiteTable, C extends IndexColumn & SQLiteColumn> {
  client: SqliteTransactionClient;
  table: T;
  options: SqliteRepositoryOptions<T, C>;
  h: ReturnType<typeof createRepoHelpers<T>>;
  readonly repo: () => SqliteRepository<T, C["_"]["data"]>;
}
