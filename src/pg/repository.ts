import { eq, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { DbOptimisticLockError } from "../core/errors.js";
import { buildOffsetPage } from "../core/pagination.js";
import {
  type WritePolicy,
  type DialectReadOptions,
  type RepositoryUpdateOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../internal/contracts.js";
import { beginEffects, flushEffects, commitContext, activeEffects } from "../internal/effects.js";
import {
  applyRepoExtensions,
  requireFound,
  soleRow,
  type Extended,
} from "../internal/extensions.js";
import { pruneOptions, walkPlan } from "../internal/iteration.js";
import { createRepoHelpers, type RepoView } from "../internal/lifecycle.js";
import { resolveTableColumnKey } from "../sql/columns.js";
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
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

  function buildRepo<TExtra extends Record<string, unknown>>(
    executor: PgExecutor,
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
    view: RepoView = {},
  ): PgRepository<TTable, TId> & TExtra {
    const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
    const h = createRepoHelpers(table, options, "createPgRepository", view);
    const base: PgRepository<TTable, TId> = {
      db: executor,
      table,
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
      async *iterate(opts = {}) {
        const plan = walkPlan(options.idColumn, h.idKey, opts);
        for (let query = plan.next(); query; query = plan.next()) {
          const rows = await base.findMany(query);
          plan.advance(rows);
          if (rows.length) yield rows;
        }
      },
      async *lazyById(opts) {
        for await (const rows of base.iterate(opts)) yield* rows;
      },
      async chunkById(chunkSize, visit) {
        let count = 0;
        for await (const rows of base.iterate({ chunkSize })) {
          count += rows.length;
          if ((await visit(rows)) === false) break;
        }
        return count;
      },
      async eachById(visit, opts) {
        let count = 0;
        for await (const row of base.lazyById(opts)) {
          count++;
          if ((await visit(row)) === false) break;
        }
        return count;
      },
      async prune(opts) {
        const plan = pruneOptions(opts);
        const result = { matched: 0, deleted: 0 };
        for await (const rows of base.iterate(plan)) {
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
      scope(where) {
        return buildRepo<TExtra>(executor, extensions, h.scoped(where)) as typeof this;
      },
      withDeleted() {
        return buildRepo<TExtra>(executor, extensions, { ...view, deleted: "all" }) as typeof this;
      },
      onlyDeleted() {
        return buildRepo<TExtra>(executor, extensions, { ...view, deleted: "only" }) as typeof this;
      },
      async sole(where) {
        return soleRow(await base.findMany({ where, limit: 2 }));
      },
      async findByIdsOrThrow(ids, opts) {
        const rows = await base.findByIds(ids, opts);
        return requireFound(rows.length === new Set(ids).size ? rows : null, "Missing records");
      },
      async doesntExist(where) {
        return !(await base.exists(where));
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
      async insertOrIgnore(row) {
        const rows = (await executor
          .insert(table)
          .values(h.stampInsert(row) as never)
          .onConflictDoNothing()
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async findOrCreate(match, values) {
        const { row, target } = h.policy.lookup(match, values);
        const stamped = h.stampInsert(row);
        const where = h.conflictWhere(row as TInsert, target);
        const existing = await base.findOne(where);
        if (existing) return { row: existing, created: false };
        const rows = (await executor
          .insert(table)
          .values(stamped as never)
          .onConflictDoNothing({ target: target as IndexColumn[] })
          .returning()) as unknown as TSelect[];
        if (rows[0]) return { row: rows[0], created: true };
        return { row: await base.findOneOrThrow(where), created: false };
      },
      async firstOrCreate(match, values) {
        return (await base.findOrCreate(match, values)).row;
      },
      async updateOrCreate(match, values) {
        const { row, target } = h.policy.lookup(match, values);
        h.policy.validate(values, "update");
        return base.upsertOne(row as TInsert, {
          target: target as IndexColumn[],
          updateMode: "provided",
          excludeFromUpdate: Object.keys(match),
        });
      },
      batchUpdate(items) {
        const parent = activeEffects(executor);
        return executor
          .transaction(async (tx) => {
            const effects = beginEffects(tx);
            try {
              const bound = base.withTx(tx);
              const result: TSelect[] = [];
              for (const { id, set, expectedVersion } of items)
                result.push(await bound.updateByIdOrThrow(id, set, { expectedVersion }));
              return { result, pending: effects.pending };
            } finally {
              effects.close();
            }
          })
          .then(async ({ result, pending }) => {
            if (parent) for (const fn of pending) parent.afterCommit(fn);
            else await flushEffects(pending);
            return result;
          });
      },
      async insert(row) {
        h.policy.validate(row, "insert");
        for (const observer of observers)
          if (observer.beforeInsert) row = await observer.beforeInsert(row);
        const rows = (await executor
          .insert(table)
          .values(h.stampInsert(row as Record<string, unknown>) as never)
          .returning()) as unknown as TSelect[];
        for (const observer of observers)
          if (observer.afterInsert) await observer.afterInsert(rows[0]!, commitContext(executor));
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
        return (
          rows[0] ??
          base.findOneOrThrow(h.conflictWhere(row, upsertOpts.target), { includeDeleted: true })
        );
      },
      async updateById(id, patch, readOpts) {
        const predicate = h.policy.condition(eq(options.idColumn, id), readOpts?.expectedVersion);
        const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) return base.findById(id, readOpts);
        const condition = h.applySoftDeleteFilter(predicate, readOpts?.includeDeleted);
        const rows = (await executor
          .update(table)
          .set(stamped as never)
          .where(condition)
          .returning()) as unknown as TSelect[];
        if (!rows[0] && readOpts?.expectedVersion !== undefined) throw new DbOptimisticLockError();
        if (rows[0])
          for (const observer of observers)
            if (observer.afterUpdate) await observer.afterUpdate(rows[0], commitContext(executor));
        return rows[0] ?? null;
      },
      async updateByIdOrThrow(id, patch, readOpts) {
        return requireFound(
          await base.updateById(id, patch, readOpts),
          readOpts?.message ?? `Record not found for id "${String(id)}"`,
        );
      },
      updateMany(updateOpts: RepositoryUpdateOptions<TTable, PgColumn>): Promise<never> {
        return pgUpdateMany(
          executor,
          table,
          h.buildUpdateManyOpts(updateOpts) as never,
        ) as Promise<never>;
      },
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
      forceDeleteById: (id) => base.deleteById(id),
      async softDeleteWhere(condition) {
        const { patch, where } = h.lifecycle(condition, "softDelete");
        return extractAffectedRowCount(
          await executor
            .update(table)
            .set(patch as never)
            .where(where),
        );
      },
      async restoreWhere(condition) {
        const { patch, where } = h.lifecycle(condition, "restore");
        return extractAffectedRowCount(
          await executor
            .update(table)
            .set(patch as never)
            .where(where),
        );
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
