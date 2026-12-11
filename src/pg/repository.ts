import { eq, type InferInsertModel, type InferSelectModel, type SQL } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Simplify } from "type-fest";
import {
  applyRepoExtensions,
  createRepoHelpers,
  requireFound,
  type DialectReadOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../core/_internal.js";
import { buildOffsetPage } from "../core/pagination.js";
import { extractAffectedRowCount } from "../sql/utils.js";
import {
  pgBatchInsert,
  pgCountRows,
  pgCursorPaginate,
  pgDeleteByIds,
  pgDeleteWhere,
  pgExistsRow,
  pgFindByIds,
  pgFindMany,
  pgFindManyAndCount,
  pgUpdateMany,
  pgUpsert,
  type PgExecutor,
  type PgUpsertOptions,
} from "./queries.js";

export type PgReadOptions = DialectReadOptions;
export type PgRepositoryOptions<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
> = DialectRepositoryOptions<TTable, TIdColumn, PgColumn>;

export interface PgRepository<
  TTable extends PgTable,
  TId = string,
> extends DialectRepositoryMethods<TTable, TId, PgColumn, IndexColumn, "async"> {
  readonly db: PgExecutor;
  readonly table: TTable;
  /** Returns a repository handle bound to the given Drizzle transaction. */
  withTx(tx: PgExecutor): this;
  /** Extends the repository with custom domain methods that preserve chaining & `withTx()`. */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Simplify<this & TExtra>;
}

export function createPgRepository<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
>(
  db: PgExecutor,
  table: TTable,
  options: PgRepositoryOptions<TTable, TIdColumn>,
): PgRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

  const h = createRepoHelpers(table, options, () => new Date(), "createPgRepository");

  function buildRepo<TExtra extends Record<string, unknown>>(
    executor: PgExecutor,
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
  ): PgRepository<TTable, TId> & TExtra {
    const base: PgRepository<TTable, TId> = {
      db: executor,
      table,
      withTx(tx: PgExecutor) {
        return buildRepo<TExtra>(tx, extensions) as unknown as typeof this;
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>(executor, [
          ...extensions,
          factory as (base: never) => Record<string, unknown>,
        ]) as unknown as typeof this & TNext;
      },
      findById(id, readOpts) {
        return base.findOne(eq(options.idColumn, id), readOpts);
      },
      async findByIdOrThrow(id, readOpts) {
        return requireFound(
          await base.findById(id, readOpts),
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
          await base.findOne(where, readOpts),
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
      existsById: (id, readOpts) => base.exists(eq(options.idColumn, id), readOpts),
      async insert(row) {
        const rows = (await executor
          .insert(table)
          .values(h.stampInsert(row as Record<string, unknown>) as never)
          .returning()) as unknown as TSelect[];
        return rows[0]!;
      },
      batchInsert: (rows, batchOpts) =>
        pgBatchInsert(executor, table, h.stampInsertRows(rows), batchOpts),
      upsert(
        rows: readonly TInsert[],
        upsertOpts: Partial<PgUpsertOptions<TTable>> & { returning?: boolean | undefined } = {},
      ): Promise<never> {
        return pgUpsert(
          executor,
          table,
          h.stampInsertRows(rows),
          h.buildUpsertOpts(upsertOpts) as never,
        ) as Promise<never>;
      },
      async upsertOne(row, upsertOpts = {}) {
        const rows = await base.upsert([row], { ...upsertOpts, returning: true });
        return rows[0]!;
      },
      async updateById(id, patch, readOpts) {
        const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) return base.findById(id, readOpts);
        const condition = h.applySoftDeleteFilter(
          eq(options.idColumn, id),
          readOpts?.includeDeleted,
        );
        const rows = (await executor
          .update(table)
          .set(stamped as never)
          .where(condition)
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async updateByIdOrThrow(id, patch, readOpts) {
        return requireFound(
          await base.updateById(id, patch, readOpts),
          readOpts?.message ?? `Record not found for id "${String(id)}"`,
        );
      },
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number | undefined;
        orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[] | undefined;
        includeDeleted?: boolean | undefined;
        returning?: boolean | undefined;
      }): Promise<never> {
        return pgUpdateMany(
          executor,
          table,
          h.buildUpdateManyOpts(updateOpts as never) as never,
        ) as Promise<never>;
      },
      async deleteById(id) {
        return (
          extractAffectedRowCount(await executor.delete(table).where(eq(options.idColumn, id))) > 0
        );
      },
      deleteByIds(ids, delOpts) {
        return pgDeleteByIds(executor, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where) {
        return pgDeleteWhere(executor, table, where);
      },
      async softDeleteById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "softDelete");
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async restoreById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "restore");
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    return applyRepoExtensions<PgRepository<TTable, TId>, TExtra>(base, extensions);
  }

  return buildRepo(db, []);
}
