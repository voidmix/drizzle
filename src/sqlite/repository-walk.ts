import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { pruneOptions, walkPlan } from "../internal/iteration.js";
import { sqliteDeleteByIds } from "./queries.js";
import type { RepoContext, SqliteRepository } from "./repository-types.js";
import { runSync } from "./sync.js";
export function walkMethods<TTable extends SQLiteTable, C extends IndexColumn & SQLiteColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  SqliteRepository<TTable, C["_"]["data"]>,
  "iterate" | "lazyById" | "chunkById" | "eachById" | "prune"
> {
  const { client, table, options, h } = ctx;
  return {
    *iterate(opts = {}) {
      const plan = walkPlan(options.idColumn, h.idKey, opts);
      for (let query = plan.next(); query; query = plan.next()) {
        const rows = ctx.repo().findMany(query);
        plan.advance(rows);
        if (rows.length) yield rows;
      }
    },
    *lazyById(opts) {
      for (const rows of ctx.repo().iterate(opts)) yield* rows;
    },
    chunkById(chunkSize, visit) {
      let count = 0;
      for (const rows of ctx.repo().iterate({ chunkSize })) {
        count += rows.length;
        if (runSync(visit, rows) === false) break;
      }
      return count;
    },
    eachById(visit, opts) {
      let count = 0;
      for (const row of ctx.repo().lazyById(opts)) {
        count++;
        if (runSync(visit, row) === false) break;
      }
      return count;
    },
    prune(opts) {
      const plan = pruneOptions(opts);
      const result = { matched: 0, deleted: 0 };
      for (const rows of ctx.repo().iterate(plan)) {
        result.matched += rows.length;
        if (!plan.dryRun)
          result.deleted += sqliteDeleteByIds(
            client,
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
