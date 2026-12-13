import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  type WritePolicy,
  type DialectReadOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../internal/contracts.js";
import type { Extended } from "../internal/extensions.js";
import type { createRepoHelpers } from "../internal/lifecycle.js";
import type { PgExecutor } from "./queries.js";
export type PgReadOptions = DialectReadOptions;
export type PgRepositoryOptions<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
> = DialectRepositoryOptions<TTable, TIdColumn, PgColumn>;

export interface PgRepository<
  TTable extends PgTable,
  TId = string,
  W extends WritePolicy<TTable> = {},
> extends DialectRepositoryMethods<TTable, TId, PgColumn, IndexColumn, "async", W> {
  readonly db: PgExecutor;
  readonly table: TTable;
  /** Returns a repository handle bound to the given Drizzle transaction. */
  withTx(tx: PgExecutor): this;
  /** Extends the repository with custom domain methods that preserve chaining & `withTx()`. */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Extended<this, TExtra>;
}

export interface RepoContext<T extends PgTable, C extends IndexColumn & PgColumn> {
  executor: PgExecutor;
  table: T;
  options: PgRepositoryOptions<T, C>;
  h: ReturnType<typeof createRepoHelpers<T>>;
  readonly repo: () => PgRepository<T, C["_"]["data"]>;
}
