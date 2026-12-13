import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { pruneOptions, walkPlan } from "../internal/iteration.js";
import { pgDeleteByIds } from "./queries.js";
import type { RepoContext, PgRepository } from "./repository-types.js";
export function walkMethods<TTable extends PgTable, C extends IndexColumn & PgColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  PgRepository<TTable, C["_"]["data"]>,
  "iterate" | "lazyById" | "chunkById" | "eachById" | "prune"
> {
  const { executor, table, options, h } = ctx;
  return {
    async *iterate(opts = {}) {
      const plan = walkPlan(options.idColumn, h.idKey, opts);
      for (let query = plan.next(); query; query = plan.next()) {
        const rows = await ctx.repo().findMany(query);
        plan.advance(rows);
        if (rows.length) yield rows;
      }
    },
    async *lazyById(opts) {
      for await (const rows of ctx.repo().iterate(opts)) yield* rows;
    },
    async chunkById(chunkSize, visit) {
      let count = 0;
      for await (const rows of ctx.repo().iterate({ chunkSize })) {
        count += rows.length;
        if ((await visit(rows)) === false) break;
      }
      return count;
    },
    async eachById(visit, opts) {
      let count = 0;
      for await (const row of ctx.repo().lazyById(opts)) {
        count++;
        if ((await visit(row)) === false) break;
      }
      return count;
    },
    async prune(opts) {
      const plan = pruneOptions(opts);
      const result = { matched: 0, deleted: 0 };
      for await (const rows of ctx.repo().iterate(plan)) {
        result.matched += rows.length;
        if (!plan.dryRun)
          result.deleted += await pgDeleteByIds(
            executor,
            table,
            options.idColumn,
            rows.map((row) => Reflect.get(row, h.idKey)),
            { where: h.applySoftDeleteFilter(plan.where) },
          );
      }
      return result;
    },
  };
}
