import { eq, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { DbOptimisticLockError } from "../core/errors.js";
import { batchUpdatePlans } from "../internal/batch-update.js";
import type { RepositoryUpdateOptions } from "../internal/contracts.js";
import { beginEffects, flushEffects, commitContext, activeEffects } from "../internal/effects.js";
import { requireFound } from "../internal/extensions.js";
import { resolveTableColumnKey } from "../sql/columns.js";
import { increment } from "../sql/expressions.js";
import { pgBatchInsert, pgUpdateMany, pgUpsert, type PgUpsertOptions } from "./queries.js";
import type { RepoContext, PgRepository } from "./repository-types.js";
type WriteMethods<TTable extends PgTable, C extends IndexColumn & PgColumn> = Pick<
  PgRepository<TTable, C["_"]["data"]>,
  | "incrementById"
  | "decrementById"
  | "touch"
  | "replicate"
  | "insertOrIgnore"
  | "findOrCreate"
  | "firstOrCreate"
  | "updateOrCreate"
  | "batchUpdate"
  | "insert"
  | "batchInsert"
  | "upsert"
  | "upsertOne"
  | "updateById"
  | "updateByIdOrThrow"
  | "updateMany"
>;
export function writeMethods<TTable extends PgTable, C extends IndexColumn & PgColumn>(
  ctx: RepoContext<TTable, C>,
): WriteMethods<TTable, C> {
  const { executor, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;
  const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
  type Methods = PgRepository<TTable, C["_"]["data"]>;
  function upsert(
    rows: readonly TInsert[],
    opts: Partial<PgUpsertOptions<TTable>> & { returning?: boolean | undefined } = {},
  ) {
    const data = h.stampInsertRows(rows);
    const plan = { ...h.buildUpsertOpts(opts), target: opts.target ?? options.idColumn };
    return opts.returning === false
      ? pgUpsert(executor, table, data, { ...plan, returning: false })
      : pgUpsert(executor, table, data, { ...plan, returning: true });
  }
  function updateMany(opts: RepositoryUpdateOptions<TTable, PgColumn>) {
    const plan = {
      ...h.buildUpdateManyOpts(opts),
      idColumn: options.idColumn,
      limit: opts.limit,
      orderBy: opts.orderBy,
    };
    const set = plan.set as typeof opts.set;
    return opts.returning
      ? pgUpdateMany(executor, table, { ...plan, set, returning: true })
      : pgUpdateMany(executor, table, { ...plan, set, returning: false });
  }
  const methods: WriteMethods<TTable, C> = {
    async incrementById(id, column, by = 1) {
      const key = resolveTableColumnKey(table, column);
      if (!Number.isFinite(by)) throw new TypeError("Invalid increment");
      const rows = await ctx.repo().updateMany({
        where: eq(options.idColumn, id),
        set: { [key]: increment(column, by) } as RepositoryUpdateOptions<TTable, PgColumn>["set"],
        returning: true,
      });
      return rows[0] ?? null;
    },
    decrementById: (id, column, by = 1) => ctx.repo().incrementById(id, column, -by),
    async touch(id) {
      if (!options.updatedAtColumn) throw new TypeError("touch requires updatedAtColumn");
      return ctx.repo().updateById(id, {});
    },
    async replicate(id, overrides) {
      const current = await ctx.repo().findByIdOrThrow(id);
      return ctx.repo().insert(h.policy.copy(current, overrides) as TInsert);
    },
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
      const existing = await ctx.repo().findOne(where);
      if (existing) return { row: existing, created: false };
      const rows = (await executor
        .insert(table)
        .values(stamped as never)
        .onConflictDoNothing({ target: target as IndexColumn[] })
        .returning()) as unknown as TSelect[];
      if (rows[0]) return { row: rows[0], created: true };
      return { row: await ctx.repo().findOneOrThrow(where), created: false };
    },
    async firstOrCreate(match, values) {
      return (await ctx.repo().findOrCreate(match, values)).row;
    },
    async updateOrCreate(match, values) {
      const { row, target } = h.policy.lookup(match, values);
      h.policy.validate(values, "update");
      const rows = await ctx.repo().upsert([row as TInsert], {
        target: target as IndexColumn[],
        updateMode: "provided",
        setWhere: h.applySoftDeleteFilter(undefined),
        excludeFromUpdate: Object.keys(match),
      });
      return rows[0] ?? ctx.repo().findOneOrThrow(h.conflictWhere(row as TInsert, target));
    },
    batchUpdate(items, opts) {
      if (!items.length) return Promise.resolve([]);
      const sequential =
        observers.some((observer) => observer.afterUpdate) ||
        ctx.repo().updateById !== methods.updateById ||
        ctx.repo().updateByIdOrThrow !== methods.updateByIdOrThrow;
      const parent = activeEffects(executor);
      return executor
        .transaction(async (tx) => {
          const effects = beginEffects(tx);
          try {
            let bound: Methods | undefined;
            const result: TSelect[] = [];
            for (const plan of batchUpdatePlans(ctx, items, "pg", sequential, opts?.chunkSize)) {
              if ("item" in plan) {
                bound ??= ctx.repo().withTx(tx);
                const { id, set, expectedVersion } = plan.item;
                result.push(await bound.updateByIdOrThrow(id, set, { expectedVersion }));
              } else {
                const rows = await tx
                  .update(table)
                  .set(plan.set as never)
                  .from(plan.from)
                  .where(plan.where)
                  .returning();
                result.push(...plan.ordered(rows as unknown as TSelect[]));
              }
            }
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
    upsert: upsert as Methods["upsert"],
    async upsertOne(row, upsertOpts = {}) {
      const rows = await ctx.repo().upsert([row], { ...upsertOpts, returning: true });
      return (
        rows[0] ??
        ctx.repo().findOneOrThrow(h.conflictWhere(row, upsertOpts.target), { includeDeleted: true })
      );
    },
    async updateById(id, patch, readOpts) {
      const predicate = h.policy.condition(eq(options.idColumn, id), readOpts?.expectedVersion);
      const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
      if (Object.keys(stamped).length === 0) return ctx.repo().findById(id, readOpts);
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
        await ctx.repo().updateById(id, patch, readOpts),
        readOpts?.message ?? `Record not found for id "${String(id)}"`,
      );
    },
    updateMany: updateMany as Methods["updateMany"],
  };
  return methods;
}
