import { eq, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { DbOptimisticLockError } from "../core/errors.js";
import { batchUpdatePlans } from "../internal/batch-update.js";
import type { RepositoryUpdateOptions } from "../internal/contracts.js";
import { commitContext } from "../internal/effects.js";
import { requireFound } from "../internal/extensions.js";
import { resolveTableColumnKey } from "../sql/columns.js";
import { increment } from "../sql/expressions.js";
import {
  sqliteBatchInsert,
  sqliteUpdateMany,
  sqliteUpsert,
  type SqliteUpsertOptions,
} from "./queries.js";
import type { RepoContext, SqliteRepository } from "./repository-types.js";
import { runSync } from "./sync.js";
type WriteMethods<TTable extends SQLiteTable, C extends IndexColumn & SQLiteColumn> = Pick<
  SqliteRepository<TTable, C["_"]["data"]>,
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
export function writeMethods<TTable extends SQLiteTable, C extends IndexColumn & SQLiteColumn>(
  ctx: RepoContext<TTable, C>,
): WriteMethods<TTable, C> {
  const { client, table, options, h } = ctx;
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;
  const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
  type Methods = SqliteRepository<TTable, C["_"]["data"]>;
  function upsert(
    rows: readonly TInsert[],
    opts: Partial<SqliteUpsertOptions<TTable>> & { returning?: boolean | undefined } = {},
  ) {
    const data = h.stampInsertRows(rows);
    const plan = { ...h.buildUpsertOpts(opts), target: opts.target ?? options.idColumn };
    return opts.returning === false
      ? sqliteUpsert(client, table, data, { ...plan, returning: false })
      : sqliteUpsert(client, table, data, { ...plan, returning: true });
  }
  function updateMany(opts: RepositoryUpdateOptions<TTable, SQLiteColumn>) {
    const plan = {
      ...h.buildUpdateManyOpts(opts),
      idColumn: options.idColumn,
      limit: opts.limit,
      orderBy: opts.orderBy,
    };
    const set = plan.set as typeof opts.set;
    return opts.returning
      ? sqliteUpdateMany(client, table, { ...plan, set, returning: true })
      : sqliteUpdateMany(client, table, { ...plan, set, returning: false });
  }
  const methods: WriteMethods<TTable, C> = {
    incrementById(id, column, by = 1) {
      const key = resolveTableColumnKey(table, column);
      if (!Number.isFinite(by)) throw new TypeError("Invalid increment");
      const rows = ctx.repo().updateMany({
        where: eq(options.idColumn, id),
        set: { [key]: increment(column, by) } as RepositoryUpdateOptions<
          TTable,
          SQLiteColumn
        >["set"],
        returning: true,
      });
      return rows[0] ?? null;
    },
    decrementById: (id, column, by = 1) => ctx.repo().incrementById(id, column, -by),
    touch(id) {
      if (!options.updatedAtColumn) throw new TypeError("touch requires updatedAtColumn");
      return ctx.repo().updateById(id, {});
    },
    replicate(id, overrides) {
      const current = ctx.repo().findByIdOrThrow(id);
      return ctx.repo().insert(h.policy.copy(current, overrides) as TInsert);
    },
    insertOrIgnore(row) {
      const rows = client.db
        .insert(table)
        .values(h.stampInsert(row) as never)
        .onConflictDoNothing()
        .returning()
        .all() as unknown as TSelect[];
      return rows[0] ?? null;
    },
    findOrCreate(match, values) {
      const { row, target } = h.policy.lookup(match, values);
      const stamped = h.stampInsert(row);
      const where = h.conflictWhere(row as TInsert, target);
      const existing = ctx.repo().findOne(where);
      if (existing) return { row: existing, created: false };
      const rows = client.db
        .insert(table)
        .values(stamped as never)
        .onConflictDoNothing({ target: target as IndexColumn[] })
        .returning()
        .all() as unknown as TSelect[];
      if (rows[0]) return { row: rows[0], created: true };
      return { row: ctx.repo().findOneOrThrow(where), created: false };
    },
    firstOrCreate(match, values) {
      return ctx.repo().findOrCreate(match, values).row;
    },
    updateOrCreate(match, values) {
      const { row, target } = h.policy.lookup(match, values);
      h.policy.validate(values, "update");
      const rows = ctx.repo().upsert([row as TInsert], {
        target: target as IndexColumn[],
        updateMode: "provided",
        setWhere: h.applySoftDeleteFilter(undefined),
        excludeFromUpdate: Object.keys(match),
      });
      return rows[0] ?? ctx.repo().findOneOrThrow(h.conflictWhere(row as TInsert, target));
    },
    batchUpdate(items, opts) {
      if (!items.length) return [];
      const sequential =
        observers.some((observer) => observer.afterUpdate) ||
        ctx.repo().updateById !== methods.updateById ||
        ctx.repo().updateByIdOrThrow !== methods.updateByIdOrThrow;
      return client.transaction(() => {
        const bound = ctx.repo();
        const result: TSelect[] = [];
        for (const plan of batchUpdatePlans(ctx, items, "sqlite", sequential, opts?.chunkSize)) {
          if ("item" in plan) {
            const { id, set, expectedVersion } = plan.item;
            result.push(bound.updateByIdOrThrow(id, set, { expectedVersion }));
          } else {
            const rows = client.db
              .update(table)
              .set(plan.set as never)
              .from(plan.from)
              .where(plan.where)
              .returning()
              .all();
            result.push(...plan.ordered(rows as unknown as TSelect[]));
          }
        }
        return result;
      });
    },
    insert(row) {
      h.policy.validate(row, "insert");
      for (const observer of observers)
        if (observer.beforeInsert) row = runSync(observer.beforeInsert, row);
      const rows = client.db
        .insert(table)
        .values(h.stampInsert(row as Record<string, unknown>) as never)
        .returning()
        .all() as unknown as TSelect[];
      for (const observer of observers)
        if (observer.afterInsert) runSync(observer.afterInsert, rows[0]!, commitContext(client.db));
      return rows[0]!;
    },
    batchInsert: (rows, batchOpts) =>
      sqliteBatchInsert(client, table, h.stampInsertRows(rows), batchOpts),
    upsert: upsert as Methods["upsert"],
    upsertOne: (row, upsertOpts = {}) =>
      ctx.repo().upsert([row], { ...upsertOpts, returning: true })[0] ??
      ctx.repo().findOneOrThrow(h.conflictWhere(row, upsertOpts.target), { includeDeleted: true }),
    updateById(id, patch, readOpts) {
      const predicate = h.policy.condition(eq(options.idColumn, id), readOpts?.expectedVersion);
      const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
      if (Object.keys(stamped).length === 0) return ctx.repo().findById(id, readOpts);
      const condition = h.applySoftDeleteFilter(predicate, readOpts?.includeDeleted);
      const rows = client.db
        .update(table)
        .set(stamped as never)
        .where(condition)
        .returning()
        .all() as unknown as TSelect[];
      if (!rows[0] && readOpts?.expectedVersion !== undefined) throw new DbOptimisticLockError();
      if (rows[0])
        for (const observer of observers)
          if (observer.afterUpdate)
            runSync(observer.afterUpdate, rows[0], commitContext(client.db));
      return rows[0] ?? null;
    },
    updateByIdOrThrow: (id, patch, readOpts) =>
      requireFound(
        ctx.repo().updateById(id, patch, readOpts),
        readOpts?.message ?? `Record not found for id "${String(id)}"`,
      ),
    updateMany: updateMany as Methods["updateMany"],
  };
  return methods;
}
