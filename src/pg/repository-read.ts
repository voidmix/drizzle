import { type SQL, asc, desc, eq, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { buildOffsetPage } from "../core/pagination.js";
import type { Projection } from "../internal/contracts.js";
import { requireFound, soleRow } from "../internal/extensions.js";
import { resolveTableColumnKey } from "../sql/columns.js";
import {
  pgCountRows,
  pgCursorPaginate,
  pgExistsRow,
  pgFindByIds,
  pgFindMany,
  pgFindManyAndCount,
} from "./queries.js";
import type { RepoContext, PgRepository } from "./repository-types.js";
export function readMethods<TTable extends PgTable, C extends IndexColumn & PgColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  PgRepository<TTable, C["_"]["data"]>,
  | "latest"
  | "oldest"
  | "aggregate"
  | "groupBy"
  | "sole"
  | "findByIdsOrThrow"
  | "doesntExist"
  | "pluck"
  | "value"
  | "findById"
  | "findByIdOrThrow"
  | "findByIds"
  | "findOne"
  | "findOneOrThrow"
  | "findMany"
  | "paginate"
  | "cursorPaginate"
  | "count"
  | "exists"
  | "existsById"
> {
  const { executor, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  return {
    async latest(column, where) {
      resolveTableColumnKey(table, column);
      return (await ctx.repo().findMany({ where, orderBy: desc(column), limit: 1 }))[0] ?? null;
    },
    async oldest(column, where) {
      resolveTableColumnKey(table, column);
      return (await ctx.repo().findMany({ where, orderBy: asc(column), limit: 1 }))[0] ?? null;
    },
    async aggregate({ select, where }) {
      const rows = await executor
        .select(select as Record<string, SQL>)
        .from(table as PgTable)
        .where(h.applySoftDeleteFilter(where));
      return rows[0]! as Projection<typeof select>;
    },
    async groupBy({ by, select, where }) {
      if (!by.length) throw new TypeError("groupBy requires columns");
      for (const column of by) resolveTableColumnKey(table, column);
      return (await executor
        .select(select as Record<string, SQL>)
        .from(table as PgTable)
        .where(h.applySoftDeleteFilter(where))
        .groupBy(...by)) as Projection<typeof select>[];
    },
    async sole(where) {
      return soleRow(await ctx.repo().findMany({ where, limit: 2 }));
    },
    async findByIdsOrThrow(ids, opts) {
      const rows = await ctx.repo().findByIds(ids, opts);
      return requireFound(rows.length === new Set(ids).size ? rows : null, "Missing records");
    },
    async doesntExist(where) {
      return !(await ctx.repo().exists(where));
    },
    async pluck(column, where) {
      resolveTableColumnKey(table, column);
      const rows = await executor
        .select({ value: column })
        .from(table as PgTable)
        .where(h.applySoftDeleteFilter(where));
      return rows.map((row) => row.value);
    },
    async value(column, where) {
      resolveTableColumnKey(table, column);
      const rows = await executor
        .select({ value: column })
        .from(table as PgTable)
        .where(h.applySoftDeleteFilter(where))
        .limit(1);
      return rows[0]?.value ?? null;
    },
    findById(id, readOpts) {
      return ctx.repo().findOne(eq(options.idColumn, id), readOpts);
    },
    async findByIdOrThrow(id, readOpts) {
      return requireFound(
        await ctx.repo().findById(id, readOpts),
        readOpts?.message ?? `Record not found for id "${String(id)}"`,
      );
    },
    findByIds: (ids, readOpts) =>
      pgFindByIds(executor, table, options.idColumn, ids, h.buildFindByIdsOpts(readOpts)),
    async findOne(where, readOpts) {
      const condition = h.applySoftDeleteFilter(where, readOpts?.includeDeleted);
      const rows = (await executor
        .select()
        .from(table as PgTable)
        .where(condition)
        .limit(1)) as unknown as TSelect[];
      return rows[0] ?? null;
    },
    async findOneOrThrow(where, readOpts) {
      return requireFound(
        await ctx.repo().findOne(where, readOpts),
        readOpts?.message ?? "Record not found",
      );
    },
    findMany: (queryOpts = {}) => pgFindMany(executor, h.buildFindManyOpts(queryOpts)),
    async paginate(pageOpts) {
      const { page, pageSize, queryOpts } = h.buildPaginateOpts(pageOpts);
      const { items, total } = await pgFindManyAndCount(executor, queryOpts);
      return buildOffsetPage(items, { page, pageSize, total });
    },
    cursorPaginate: (cursorOpts) => pgCursorPaginate(executor, h.buildCursorOpts(cursorOpts)),
    count: (where, readOpts) =>
      pgCountRows(executor, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)),
    exists: (where, readOpts) =>
      pgExistsRow(executor, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)!),
    existsById: (id, readOpts) => ctx.repo().exists(eq(options.idColumn, id), readOpts),
  };
}
