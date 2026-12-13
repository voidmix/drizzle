import { type SQL, eq, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { commitContext } from "../internal/effects.js";
import { extractAffectedRowCount } from "../sql/utils.js";
import { sqliteDeleteByIds, sqliteDeleteWhere } from "./queries.js";
import type { RepoContext, SqliteRepository } from "./repository-types.js";
import { runSync } from "./sync.js";
export function deleteMethods<TTable extends SQLiteTable, C extends IndexColumn & SQLiteColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  SqliteRepository<TTable, C["_"]["data"]>,
  | "deleteById"
  | "deleteByIds"
  | "deleteWhere"
  | "forceDeleteById"
  | "softDeleteWhere"
  | "restoreWhere"
  | "softDeleteById"
  | "restoreById"
> {
  const { client, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
  function updateWhere(condition: SQL, action: "softDelete" | "restore") {
    const { patch, where } = h.lifecycle(condition, action);
    return extractAffectedRowCount(
      client.db
        .update(table)
        .set(patch as never)
        .where(where)
        .run(),
    );
  }
  function updateOne(id: C["_"]["data"], action: "softDelete" | "restore") {
    const { patch, where } = h.buildLifecycleUpdate(id, action);
    const rows = client.db
      .update(table)
      .set(patch as never)
      .where(where)
      .returning()
      .all() as unknown as TSelect[];
    if (rows[0])
      for (const observer of observers) {
        const hook = action === "softDelete" ? observer.afterSoftDelete : observer.afterRestore;
        if (hook) runSync(hook, rows[0], commitContext(client.db));
      }
    return rows[0] ?? null;
  }
  return {
    deleteById(id) {
      const deleted =
        extractAffectedRowCount(
          client.db
            .delete(table)
            .where(h.deleteFilter(eq(options.idColumn, id)))
            .run(),
        ) > 0;
      if (deleted)
        for (const observer of observers)
          if (observer.afterDelete) runSync(observer.afterDelete, id, commitContext(client.db));
      return deleted;
    },
    deleteByIds(ids, delOpts) {
      return sqliteDeleteByIds(client, table, options.idColumn, ids, {
        ...delOpts,
        where: h.buildFindByIdsOpts({ includeDeleted: true }).where,
      });
    },
    deleteWhere(where) {
      return sqliteDeleteWhere(client.db, table, h.deleteFilter(where));
    },
    forceDeleteById: (id) => ctx.repo().deleteById(id),
    softDeleteWhere: (where) => updateWhere(where, "softDelete"),
    restoreWhere: (where) => updateWhere(where, "restore"),
    softDeleteById: (id) => updateOne(id, "softDelete"),
    restoreById: (id) => updateOne(id, "restore"),
  };
}
