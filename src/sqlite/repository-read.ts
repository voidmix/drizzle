import { type SQL, asc, desc, eq, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { buildOffsetPage } from "../core/pagination.js";
import type { Projection } from "../internal/contracts.js";
import { requireFound, soleRow } from "../internal/extensions.js";
import { resolveTableColumnKey } from "../sql/columns.js";
import {
  sqliteCountRows,
  sqliteCursorPaginate,
  sqliteExistsRow,
  sqliteFindByIds,
  sqliteFindMany,
  sqliteFindManyAndCount,
} from "./queries.js";
import type { RepoContext, SqliteRepository } from "./repository-types.js";
export function readMethods<TTable extends SQLiteTable, C extends IndexColumn & SQLiteColumn>(
  ctx: RepoContext<TTable, C>,
): Pick<
  SqliteRepository<TTable, C["_"]["data"]>,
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
  const { client, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  return {
    latest(column, where) {
      resolveTableColumnKey(table, column);
      return ctx.repo().findMany({ where, orderBy: desc(column), limit: 1 })[0] ?? null;
    },
    oldest(column, where) {
      resolveTableColumnKey(table, column);
      return ctx.repo().findMany({ where, orderBy: asc(column), limit: 1 })[0] ?? null;
    },
    aggregate({ select, where }) {
      const rows = client.db
        .select(select as Record<string, SQL>)
        .from(table as SQLiteTable)
        .where(h.applySoftDeleteFilter(where))
        .all();
      return rows[0]! as Projection<typeof select>;
    },
    groupBy({ by, select, where }) {
      if (!by.length) throw new TypeError("groupBy requires columns");
      for (const column of by) resolveTableColumnKey(table, column);
      return client.db
        .select(select as Record<string, SQL>)
        .from(table as SQLiteTable)
        .where(h.applySoftDeleteFilter(where))
        .groupBy(...by)
        .all() as Projection<typeof select>[];
    },
    sole(where) {
      return soleRow(ctx.repo().findMany({ where, limit: 2 }));
    },
    findByIdsOrThrow(ids, opts) {
      const rows = ctx.repo().findByIds(ids, opts);
      return requireFound(rows.length === new Set(ids).size ? rows : null, "Missing records");
    },
    doesntExist(where) {
      return !ctx.repo().exists(where);
    },
    pluck(column, where) {
      resolveTableColumnKey(table, column);
      const rows = client.db
        .select({ value: column })
        .from(table as SQLiteTable)
        .where(h.applySoftDeleteFilter(where))
        .all();
      return rows.map((row) => row.value);
    },
    value(column, where) {
      resolveTableColumnKey(table, column);
      const rows = client.db
        .select({ value: column })
        .from(table as SQLiteTable)
        .where(h.applySoftDeleteFilter(where))
        .limit(1)
        .all();
      return rows[0]?.value ?? null;
    },
    findById(id, readOpts) {
      return ctx.repo().findOne(eq(options.idColumn, id), readOpts);
    },
    findByIdOrThrow(id, readOpts) {
      return requireFound(
        ctx.repo().findById(id, readOpts),
        readOpts?.message ?? `Record not found for id "${String(id)}"`,
      );
    },
    findByIds: (ids, readOpts) =>
      sqliteFindByIds(client.db, table, options.idColumn, ids, h.buildFindByIdsOpts(readOpts)),
    findOne(where, readOpts) {
      const condition = h.applySoftDeleteFilter(where, readOpts?.includeDeleted);
      const rows = client.db
        .select()
        .from(table as SQLiteTable)
        .where(condition)
        .limit(1)
        .all() as unknown as TSelect[];
      return rows[0] ?? null;
    },
    findOneOrThrow: (where, readOpts) =>
      requireFound(ctx.repo().findOne(where, readOpts), readOpts?.message ?? "Record not found"),
    findMany: (queryOpts = {}) => sqliteFindMany(client.db, h.buildFindManyOpts(queryOpts)),
    paginate(pageOpts) {
      const { page, pageSize, queryOpts } = h.buildPaginateOpts(pageOpts);
      const { items, total } = sqliteFindManyAndCount(client.db, queryOpts);
      return buildOffsetPage(items, { page, pageSize, total });
    },
    cursorPaginate: (cursorOpts) => sqliteCursorPaginate(client.db, h.buildCursorOpts(cursorOpts)),
    count: (where, readOpts) =>
      sqliteCountRows(client.db, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)),
    exists: (where, readOpts) =>
      sqliteExistsRow(client.db, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)!),
    existsById: (id, readOpts) => ctx.repo().exists(eq(options.idColumn, id), readOpts),
  };
}
