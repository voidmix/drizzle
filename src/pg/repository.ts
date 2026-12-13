import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { WritePolicy } from "../internal/contracts.js";
import { applyRepoExtensions, type Extended } from "../internal/extensions.js";
import { createRepoHelpers, type RepoView } from "../internal/lifecycle.js";
import type { PgExecutor } from "./queries.js";
import { deleteMethods } from "./repository-delete.js";
import { readMethods } from "./repository-read.js";
import type { RepoContext, PgRepository, PgRepositoryOptions } from "./repository-types.js";
import { walkMethods } from "./repository-walk.js";
import { writeMethods } from "./repository-write.js";
export type { PgRepository, PgRepositoryOptions, PgReadOptions } from "./repository-types.js";
export function createPgRepository<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
  const W extends WritePolicy<TTable> = {},
>(
  db: PgExecutor,
  table: TTable,
  options: PgRepositoryOptions<TTable, TIdColumn> & { writable?: W | undefined },
): PgRepository<TTable, TIdColumn["_"]["data"], W>;
export function createPgRepository<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
>(
  db: PgExecutor,
  table: TTable,
  options: PgRepositoryOptions<TTable, TIdColumn>,
): PgRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];

  function buildRepo<TExtra extends Record<string, unknown>>(
    executor: PgExecutor,
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
    view: RepoView = {},
  ): PgRepository<TTable, TId> & TExtra {
    const h = createRepoHelpers(table, options, "createPgRepository", view);
    const ctx: RepoContext<TTable, TIdColumn> = {
      table,
      options,
      h,
      executor,
      get repo() {
        return base;
      },
    };
    const base: PgRepository<TTable, TId> = {
      db: executor,
      table,
      ...walkMethods(ctx),
      ...readMethods(ctx),
      ...writeMethods(ctx),
      ...deleteMethods(ctx),
      withTx(tx: PgExecutor) {
        return buildRepo<TExtra>(tx, extensions, view) as unknown as typeof this;
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>(
          executor,
          [...extensions, factory as (base: never) => Record<string, unknown>],
          view,
        ) as unknown as Extended<typeof this, TNext>;
      },
      scope(where) {
        return buildRepo<TExtra>(executor, extensions, h.scoped(where)) as typeof this;
      },
      withDeleted() {
        return buildRepo<TExtra>(executor, extensions, { ...view, deleted: "all" }) as typeof this;
      },
      onlyDeleted() {
        return buildRepo<TExtra>(executor, extensions, { ...view, deleted: "only" }) as typeof this;
      },
    };

    return applyRepoExtensions<PgRepository<TTable, TId>, TExtra>(base, extensions);
  }

  return buildRepo(db, []);
}
