import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { WritePolicy } from "../internal/contracts.js";
import { applyRepoExtensions, type Extended } from "../internal/extensions.js";
import { createRepoHelpers, type RepoView } from "../internal/lifecycle.js";
import { type SqliteTransactionClient, type SyncResult } from "./queries.js";
import { deleteMethods } from "./repository-delete.js";
import { readMethods } from "./repository-read.js";
import type { RepoContext, SqliteRepository, SqliteRepositoryOptions } from "./repository-types.js";
import { walkMethods } from "./repository-walk.js";
import { writeMethods } from "./repository-write.js";
import { runSync } from "./sync.js";
export type {
  SqliteRepository,
  SqliteRepositoryOptions,
  SqliteReadOptions,
} from "./repository-types.js";
export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
  const W extends WritePolicy<TTable> = {},
>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn> & { writable?: W | undefined },
): SqliteRepository<TTable, TIdColumn["_"]["data"], W>;
export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn>,
): SqliteRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];

  function buildRepo<TExtra extends Record<string, unknown>>(
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
    view: RepoView = {},
  ): SqliteRepository<TTable, TId> & TExtra {
    const h = createRepoHelpers(table, options, "createSqliteRepository", view);
    const ctx: RepoContext<TTable, TIdColumn> = {
      table,
      options,
      h,
      client,
      get repo() {
        return base;
      },
    };
    const base: SqliteRepository<TTable, TId> = {
      client,
      db: client.db,
      table,
      ...walkMethods(ctx),
      ...readMethods(ctx),
      ...writeMethods(ctx),
      ...deleteMethods(ctx),
      inTransaction<T>(fn: (repo: typeof this) => SyncResult<T>): T {
        return client.transaction(() => runSync(fn, this));
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>(
          [...extensions, factory as (base: never) => Record<string, unknown>],
          view,
        ) as unknown as Extended<typeof this, TNext>;
      },
      scope(where) {
        return buildRepo<TExtra>(extensions, h.scoped(where)) as typeof this;
      },
      withDeleted() {
        return buildRepo<TExtra>(extensions, { ...view, deleted: "all" }) as typeof this;
      },
      onlyDeleted() {
        return buildRepo<TExtra>(extensions, { ...view, deleted: "only" }) as typeof this;
      },
    };

    return applyRepoExtensions<SqliteRepository<TTable, TId>, TExtra>(base, extensions);
  }

  return buildRepo([]);
}
