import { eq, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { DbOptimisticLockError } from "../core/errors.js";
import { buildOffsetPage } from "../core/pagination.js";
import {
  type WritePolicy,
  type DialectReadOptions,
  type RepositoryUpdateOptions,
  type DialectRepositoryMethods,
  type DialectRepositoryOptions,
} from "../internal/contracts.js";
import { commitContext } from "../internal/effects.js";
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
  sqliteBatchInsert,
  sqliteCountRows,
  sqliteCursorPaginate,
  sqliteDeleteByIds,
  sqliteDeleteWhere,
  sqliteExistsRow,
  sqliteFindByIds,
  sqliteFindMany,
  sqliteFindManyAndCount,
  sqliteUpdateMany,
  sqliteUpsert,
  type SqliteDatabaseHandle,
  type SqliteTransactionClient,
  type SyncResult,
  type SqliteUpsertOptions,
} from "./queries.js";
import { runSync } from "./sync.js";

export type SqliteReadOptions = DialectReadOptions;
export type SqliteRepositoryOptions<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
> = DialectRepositoryOptions<TTable, TIdColumn, SQLiteColumn>;

export interface SqliteRepository<
  TTable extends SQLiteTable,
  TId = string,
  W extends WritePolicy<TTable> = {},
> extends DialectRepositoryMethods<TTable, TId, SQLiteColumn, IndexColumn, "sync", W> {
  readonly client: SqliteTransactionClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (repo: this) => SyncResult<T>): T;
  /** Extends the repository with custom domain methods (supports chaining). */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: this) => TExtra,
  ): Extended<this, TExtra>;
}

export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
  const W extends WritePolicy<TTable> = {},
>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn> & { writable?: W | undefined },
): SqliteRepository<TTable, TIdColumn["_"]["data"], W>;
export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & SQLiteColumn,
>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn>,
): SqliteRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

  function buildRepo<TExtra extends Record<string, unknown>>(
    extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
    view: RepoView = {},
  ): SqliteRepository<TTable, TId> & TExtra {
    const observers = [...(options.hooks ? [options.hooks] : []), ...(options.observers ?? [])];
    const h = createRepoHelpers(table, options, "createSqliteRepository", view);
    const base: SqliteRepository<TTable, TId> = {
      client,
      db: client.db,
      table,
      inTransaction<T>(fn: (repo: typeof this) => SyncResult<T>): T {
        return client.transaction(() => runSync(fn, this));
      },
      extend<TNext extends Record<string, unknown>>(factory: (current: typeof this) => TNext) {
        return buildRepo<TExtra & TNext>(
          [...extensions, factory as (base: never) => Record<string, unknown>],
          view,
        ) as unknown as Extended<typeof this, TNext>;
      },
      *iterate(opts = {}) {
        const plan = walkPlan(options.idColumn, h.idKey, opts);
        for (let query = plan.next(); query; query = plan.next()) {
          const rows = base.findMany(query);
          plan.advance(rows);
          if (rows.length) yield rows;
        }
      },
      *lazyById(opts) {
        for (const rows of base.iterate(opts)) yield* rows;
      },
      chunkById(chunkSize, visit) {
        let count = 0;
        for (const rows of base.iterate({ chunkSize })) {
          count += rows.length;
          if (runSync(visit, rows) === false) break;
        }
        return count;
      },
      eachById(visit, opts) {
        let count = 0;
        for (const row of base.lazyById(opts)) {
          count++;
          if (runSync(visit, row) === false) break;
        }
        return count;
      },
      prune(opts) {
        const plan = pruneOptions(opts);
        const result = { matched: 0, deleted: 0 };
        for (const rows of base.iterate(plan)) {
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
      scope(where) {
        return buildRepo<TExtra>(extensions, h.scoped(where)) as typeof this;
      },
      withDeleted() {
        return buildRepo<TExtra>(extensions, { ...view, deleted: "all" }) as typeof this;
      },
      onlyDeleted() {
        return buildRepo<TExtra>(extensions, { ...view, deleted: "only" }) as typeof this;
      },
      sole(where) {
        return soleRow(base.findMany({ where, limit: 2 }));
      },
      findByIdsOrThrow(ids, opts) {
        const rows = base.findByIds(ids, opts);
        return requireFound(rows.length === new Set(ids).size ? rows : null, "Missing records");
      },
      doesntExist(where) {
        return !base.exists(where);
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
        return base.findOne(eq(options.idColumn, id), readOpts);
      },
      findByIdOrThrow(id, readOpts) {
        return requireFound(
          base.findById(id, readOpts),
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
        requireFound(base.findOne(where, readOpts), readOpts?.message ?? "Record not found"),
      findMany: (queryOpts = {}) => sqliteFindMany(client.db, h.buildFindManyOpts(queryOpts)),
      paginate(pageOpts) {
        const { page, pageSize, queryOpts } = h.buildPaginateOpts(pageOpts);
        const { items, total } = sqliteFindManyAndCount(client.db, queryOpts);
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate: (cursorOpts) =>
        sqliteCursorPaginate(client.db, h.buildCursorOpts(cursorOpts)),
      count: (where, readOpts) =>
        sqliteCountRows(client.db, table, h.applySoftDeleteFilter(where, readOpts?.includeDeleted)),
      exists: (where, readOpts) =>
        sqliteExistsRow(
          client.db,
          table,
          h.applySoftDeleteFilter(where, readOpts?.includeDeleted)!,
        ),
      existsById: (id, readOpts) => base.exists(eq(options.idColumn, id), readOpts),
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
        const existing = base.findOne(where);
        if (existing) return { row: existing, created: false };
        const rows = client.db
          .insert(table)
          .values(stamped as never)
          .onConflictDoNothing({ target: target as IndexColumn[] })
          .returning()
          .all() as unknown as TSelect[];
        if (rows[0]) return { row: rows[0], created: true };
        return { row: base.findOneOrThrow(where), created: false };
      },
      firstOrCreate(match, values) {
        return base.findOrCreate(match, values).row;
      },
      updateOrCreate(match, values) {
        const { row, target } = h.policy.lookup(match, values);
        h.policy.validate(values, "update");
        return base.upsertOne(row as TInsert, {
          target: target as IndexColumn[],
          updateMode: "provided",
          excludeFromUpdate: Object.keys(match),
        });
      },
      batchUpdate(items) {
        return client.transaction(() => {
          const bound = base;
          const result: TSelect[] = [];
          for (const { id, set, expectedVersion } of items)
            result.push(bound.updateByIdOrThrow(id, set, { expectedVersion }));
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
          if (observer.afterInsert)
            runSync(observer.afterInsert, rows[0]!, commitContext(client.db));
        return rows[0]!;
      },
      batchInsert: (rows, batchOpts) =>
        sqliteBatchInsert(client, table, h.stampInsertRows(rows), batchOpts),
      upsert(
        rows: readonly TInsert[],
        upsertOpts: Partial<SqliteUpsertOptions<TTable>> & { returning?: boolean | undefined } = {},
      ): never {
        return sqliteUpsert(
          client,
          table,
          h.stampInsertRows(rows),
          h.buildUpsertOpts(upsertOpts) as never,
        ) as never;
      },
      upsertOne: (row, upsertOpts = {}) =>
        base.upsert([row], { ...upsertOpts, returning: true })[0] ??
        base.findOneOrThrow(h.conflictWhere(row, upsertOpts.target), { includeDeleted: true }),
      updateById(id, patch, readOpts) {
        const predicate = h.policy.condition(eq(options.idColumn, id), readOpts?.expectedVersion);
        const stamped = h.stampUpdatedAt(patch as Record<string, unknown>);
        if (Object.keys(stamped).length === 0) return base.findById(id, readOpts);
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
          base.updateById(id, patch, readOpts),
          readOpts?.message ?? `Record not found for id "${String(id)}"`,
        ),
      updateMany(updateOpts: RepositoryUpdateOptions<TTable, SQLiteColumn>): never {
        return sqliteUpdateMany(client, table, h.buildUpdateManyOpts(updateOpts) as never) as never;
      },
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
      forceDeleteById: (id) => base.deleteById(id),
      softDeleteWhere(condition) {
        const { patch, where } = h.lifecycle(condition, "softDelete");
        return extractAffectedRowCount(
          client.db
            .update(table)
            .set(patch as never)
            .where(where)
            .run(),
        );
      },
      restoreWhere(condition) {
        const { patch, where } = h.lifecycle(condition, "restore");
        return extractAffectedRowCount(
          client.db
            .update(table)
            .set(patch as never)
            .where(where)
            .run(),
        );
      },
      softDeleteById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "softDelete");
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      restoreById(id) {
        const { patch, where } = h.buildLifecycleUpdate(id, "restore");
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(where)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    return applyRepoExtensions<SqliteRepository<TTable, TId>, TExtra>(base, extensions);
  }

  return buildRepo([]);
}
