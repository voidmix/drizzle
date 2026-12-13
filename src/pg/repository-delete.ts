import { type SQL, eq, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { commitContext } from "../internal/effects.js";
import { extractAffectedRowCount } from "../sql/utils.js";
import { pgDeleteByIds, pgDeleteWhere } from "./queries.js";
import type { RepoContext, PgRepository } from "./repository-types.js";
export function deleteMethods<TTable extends PgTable, C extends IndexColumn & PgColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  PgRepository<TTable, C["_"]["data"]>,
  | "deleteById"
  | "deleteByIds"
  | "deleteWhere"
  | "forceDeleteById"
  | "softDeleteWhere"
  | "restoreWhere"
  | "softDeleteById"
  | "restoreById"
> {
  const { executor, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
  async function updateWhere(condition: SQL, action: "softDelete" | "restore") {
    const { patch, where } = h.lifecycle(condition, action);
    return extractAffectedRowCount(
      await executor
        .update(table)
        .set(patch as never)
        .where(where),
    );
  }
  async function updateOne(id: C["_"]["data"], action: "softDelete" | "restore") {
    const { patch, where } = h.buildLifecycleUpdate(id, action);
    const rows = (await executor
      .update(table)
      .set(patch as never)
      .where(where)
      .returning()) as unknown as TSelect[];
    if (rows[0])
      for (const observer of observers) {
        const hook = action === "softDelete" ? observer.afterSoftDelete : observer.afterRestore;
        if (hook) await hook(rows[0], commitContext(executor));
      }
    return rows[0] ?? null;
  }
  return {
    async deleteById(id) {
      const deleted =
        extractAffectedRowCount(
          await executor.delete(table).where(h.deleteFilter(eq(options.idColumn, id))),
        ) > 0;
      if (deleted)
        for (const observer of observers)
          if (observer.afterDelete) await observer.afterDelete(id, commitContext(executor));
      return deleted;
    },
    deleteByIds(ids, delOpts) {
      return pgDeleteByIds(executor, table, options.idColumn, ids, {
        ...delOpts,
        where: h.buildFindByIdsOpts({ includeDeleted: true }).where,
      });
    },
    async deleteWhere(where) {
      return pgDeleteWhere(executor, table, h.deleteFilter(where));
    },
    forceDeleteById: (id) => ctx.repo().deleteById(id),
    softDeleteWhere: (where) => updateWhere(where, "softDelete"),
    restoreWhere: (where) => updateWhere(where, "restore"),
    softDeleteById: (id) => updateOne(id, "softDelete"),
    restoreById: (id) => updateOne(id, "restore"),
  };
}
