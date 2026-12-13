import {
  inArray,
  sql,
  type AnyRelations,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import type {
  IndexColumn,
  SQLiteAsyncDatabase,
  SQLiteColumn,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { clampLimit, type CursorPage } from "../core/pagination.js";
import {
  type TableColumn,
  type DialectBatchInsertOptions,
  type DialectCursorPaginateOptions,
  type DialectFindManyOptions,
  type DialectUpdateManyBaseOptions,
  type DialectUpsertOptions,
} from "../internal/contracts.js";
import {
  finalizeCursorPage,
  normalizeNonNegativeInt,
  normalizeOrderBy,
  prepareBatchChunks,
  prepareCursorQuery,
  prepareIdChunks,
  prepareUpsertPlan,
  requireWriteWhere,
} from "../internal/plans.js";
import { whereAll } from "../sql/expressions.js";
import { extractAffectedRowCount } from "../sql/utils.js";

/** Driver-agnostic synchronous Drizzle v1 SQLite database handle (`node:sqlite`, `bun:sqlite`, etc.). */
export type SqliteDatabaseHandle<TRelations extends AnyRelations = AnyRelations> =
  SQLiteAsyncDatabase<"sync", unknown, TRelations>;

export type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;

/** Minimal synchronous transaction client contract accepted by SQLite query & repository helpers. */
export interface SqliteTransactionClient<TRelations extends AnyRelations = AnyRelations> {
  readonly db: SqliteDatabaseHandle<TRelations>;
  transaction<T>(fn: () => SyncResult<T>): T;
}

export type SqliteFindManyOptions<TTable extends SQLiteTable> = DialectFindManyOptions<
  TTable,
  SQLiteColumn
>;
export type SqliteCursorPaginateOptions<TTable extends SQLiteTable> =
  DialectCursorPaginateOptions<TTable>;
export type SqliteBatchInsertOptions = DialectBatchInsertOptions;
export type SqliteUpsertOptions<TTable extends SQLiteTable> = DialectUpsertOptions<
  TTable,
  IndexColumn
>;
export type SqliteUpdateManyBaseOptions<TTable extends SQLiteTable> = DialectUpdateManyBaseOptions<
  TTable,
  SQLiteColumn
>;

const SQLITE_SAFE_BIND_PARAMS = 900;

export function sqliteCountRows<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  table: TTable,
  where?: SQL,
): number {
  const base = db.select({ count: sql<number>`count(*)` }).from(table as SQLiteTable);
  const rows = where ? base.where(where).all() : base.all();
  return Number(rows[0]?.count ?? 0);
}

export function sqliteExistsRow<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  table: TTable,
  where: SQL,
): boolean {
  return (
    db
      .select({ present: sql<number>`1` })
      .from(table as SQLiteTable)
      .where(where)
      .limit(1)
      .all().length > 0
  );
}

function buildSqliteSelectQuery<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
) {
  const base = db.select().from(options.table as SQLiteTable);
  const filtered = options.where ? base.where(options.where) : base;
  const orderList = normalizeOrderBy(options.orderBy);
  return orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;
}

export function sqliteFindMany<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
): InferSelectModel<TTable>[] {
  const ordered = buildSqliteSelectQuery(db, options);
  const offset = normalizeNonNegativeInt(options.offset, 0);
  const limited =
    options.limit !== undefined
      ? ordered.limit(clampLimit(options.limit, { defaultLimit: 50, maxLimit: 10_000 }))
      : offset > 0
        ? ordered.limit(-1)
        : ordered;
  const finalQuery = offset > 0 ? limited.offset(offset) : limited;
  return finalQuery.all() as unknown as InferSelectModel<TTable>[];
}

export function sqliteFindManyAndCount<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
): { items: InferSelectModel<TTable>[]; total: number } {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = normalizeNonNegativeInt(options.offset, 0);
  const ordered = buildSqliteSelectQuery(db, options);
  const items = ordered.limit(limit).offset(offset).all() as unknown as InferSelectModel<TTable>[];
  const total =
    offset === 0 && items.length < limit
      ? items.length
      : sqliteCountRows(db, options.table, options.where);
  return { items, total };
}

export function sqliteFindByIds<TTable extends SQLiteTable, C extends TableColumn<TTable>>(
  db: SqliteDatabaseHandle,
  table: TTable,
  idColumn: C,
  ids: readonly NoInfer<C["_"]["data"]>[],
  options: { where?: SQL | undefined; chunkSize?: number | undefined } = {},
): InferSelectModel<TTable>[] {
  if (ids.length === 0) return [];
  const results: InferSelectModel<TTable>[] = [];
  for (const chunk of prepareIdChunks(ids, options.chunkSize, SQLITE_SAFE_BIND_PARAMS)) {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    const rows = db
      .select()
      .from(table as SQLiteTable)
      .where(condition)
      .all() as unknown as InferSelectModel<TTable>[];
    results.push(...rows);
  }
  return results;
}

/**
 * Performs multi-column lexicographic keyset cursor pagination on SQLite.
 */
export function sqliteCursorPaginate<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteCursorPaginateOptions<TTable>,
): CursorPage<InferSelectModel<TTable>> {
  const { limit, where, orderBy } = prepareCursorQuery(options);
  const base = db.select().from(options.table as SQLiteTable);
  const filtered = where ? base.where(where) : base;
  const rows = filtered
    .orderBy(...orderBy)
    .limit(limit + 1)
    .all() as unknown as InferSelectModel<TTable>[];
  return finalizeCursorPage(rows, limit, options);
}

/**
 * Inserts rows in safely sized chunks. Skips redundant BEGIN/COMMIT when all rows fit in one chunk.
 */
export function sqliteBatchInsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteBatchInsertOptions = {},
): { insertedChunks: number; totalRows: number; affectedRows?: number } {
  let affectedRows = 0;
  if (rows.length === 0)
    return { insertedChunks: 0, totalRows: 0, ...(options.countAffected ? { affectedRows } : {}) };
  const chunks = prepareBatchChunks(table, rows, options.chunkSize, SQLITE_SAFE_BIND_PARAMS);

  const insertChunk = (chunk: readonly InferInsertModel<TTable>[]) => {
    const insert = client.db.insert(table).values(chunk as never);
    const result = (options.onConflictDoNothing ? insert.onConflictDoNothing() : insert).run();
    if (options.countAffected) affectedRows += extractAffectedRowCount(result);
  };

  if (chunks.length === 1) {
    insertChunk(chunks.items);
  } else {
    client.transaction(() => {
      for (const chunk of chunks) insertChunk(chunk);
    });
  }

  return {
    insertedChunks: chunks.length,
    totalRows: rows.length,
    ...(options.countAffected ? { affectedRows } : {}),
  };
}

/**
 * Performs single or bulk SQLite upsert (`ON CONFLICT DO UPDATE`).
 * Pass `returning: false` for bulk sync workloads to avoid materializing returned rows.
 */
export function sqliteUpsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteUpsertOptions<TTable> & { returning: false },
): number;
export function sqliteUpsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteUpsertOptions<TTable> & { returning?: true | undefined },
): InferSelectModel<TTable>[];
export function sqliteUpsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteUpsertOptions<TTable> & { returning?: boolean | undefined },
): InferSelectModel<TTable>[] | number {
  const shouldReturn = options.returning !== false;
  if (rows.length === 0) return shouldReturn ? [] : 0;

  const plans = prepareUpsertPlan(table, rows, options, SQLITE_SAFE_BIND_PARAMS);

  const execChunk = (
    { setColumns, hasUpdateColumns, setWhere }: (typeof plans)[number],
    chunk: readonly InferInsertModel<TTable>[],
  ): InferSelectModel<TTable>[] | number => {
    const baseInsert = client.db.insert(table).values(chunk as never);
    const conflictQuery = hasUpdateColumns
      ? baseInsert.onConflictDoUpdate({
          target: options.target,
          set: setColumns as never,
          ...(setWhere ? { setWhere } : {}),
          ...(options.targetWhere ? { targetWhere: options.targetWhere } : {}),
        })
      : baseInsert.onConflictDoNothing({
          target: options.target,
          ...(options.targetWhere ? { where: options.targetWhere } : {}),
        });
    return shouldReturn
      ? (conflictQuery.returning().all() as unknown as InferSelectModel<TTable>[])
      : extractAffectedRowCount(conflictQuery.run());
  };

  if (plans.length === 1 && plans[0]!.chunks.length === 1)
    return execChunk(plans[0]!, plans[0]!.chunks.items);

  const returned: InferSelectModel<TTable>[] = [];
  let affected = 0;
  client.transaction(() => {
    for (const plan of plans)
      for (const chunk of plan.chunks) {
        const res = execChunk(plan, chunk);
        if (shouldReturn) returned.push(...(res as InferSelectModel<TTable>[]));
        else affected += res as number;
      }
  });
  return shouldReturn ? returned : affected;
}

export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning: true },
): InferSelectModel<TTable>[];
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: false | undefined },
): number;
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: boolean | undefined },
): number | InferSelectModel<TTable>[] {
  const where = requireWriteWhere(options.where);
  if (Object.keys(options.set).length === 0) return options.returning ? [] : 0;

  let effectiveWhere = where;
  if (options.limit !== undefined) {
    const { idColumn } = options;
    if (!idColumn)
      throw new Error("sqliteUpdateMany requires `idColumn` when `limit` is specified.");
    const cap = normalizeNonNegativeInt(options.limit, 0);
    if (cap === 0) return options.returning ? [] : 0;
    const orderList = normalizeOrderBy(options.orderBy);
    const ids = client.db
      .select({ id: idColumn })
      .from(table as SQLiteTable)
      .where(where);
    const ordered = orderList.length ? ids.orderBy(...orderList) : ids;
    // Keep the predicate on the outer update as well, so changed rows are rechecked.
    effectiveWhere = whereAll(inArray(idColumn, ordered.limit(cap)), where)!;
  }

  const query = client.db
    .update(table)
    .set(options.set as never)
    .where(effectiveWhere);
  return options.returning
    ? (query.returning().all() as unknown as InferSelectModel<TTable>[])
    : extractAffectedRowCount(query.run());
}

export function sqliteDeleteByIds<TTable extends SQLiteTable, C extends TableColumn<TTable>>(
  client: SqliteTransactionClient,
  table: TTable,
  idColumn: C,
  ids: readonly NoInfer<C["_"]["data"]>[],
  options: { where?: SQL | undefined; chunkSize?: number | undefined } = {},
): number {
  if (ids.length === 0) return 0;
  const chunks = prepareIdChunks(ids, options.chunkSize, SQLITE_SAFE_BIND_PARAMS);

  const deleteChunk = (chunk: readonly C["_"]["data"][]) => {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    return extractAffectedRowCount(client.db.delete(table).where(condition).run());
  };

  if (chunks.length === 1) return deleteChunk(chunks.items);

  let deleted = 0;
  client.transaction(() => {
    for (const chunk of chunks) deleted += deleteChunk(chunk);
  });
  return deleted;
}

export function sqliteDeleteWhere<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  table: TTable,
  where: SQL,
): number {
  return extractAffectedRowCount(db.delete(table).where(requireWriteWhere(where)).run());
}
