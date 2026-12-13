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
  PgAsyncDatabase,
  PgAsyncTransaction,
  PgColumn,
  PgQueryResultHKT,
  PgTable,
} from "drizzle-orm/pg-core";
import { encodeCursor, clampLimit, type CursorPage } from "../core/pagination.js";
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
import { windowPage } from "../internal/window.js";
import { extractKeysetCursor } from "../sql/cursor.js";
import { whereAll } from "../sql/expressions.js";
import { extractAffectedRowCount } from "../sql/utils.js";

/** Driver-agnostic Drizzle v1 PostgreSQL database handle (`postgres.js`, PGlite, `pg`, Neon, Bun SQL). */
export type PgDatabaseHandle<TRelations extends AnyRelations = AnyRelations> = PgAsyncDatabase<
  PgQueryResultHKT,
  TRelations
>;

/** Driver-agnostic Drizzle v1 PostgreSQL transaction handle. */
export type PgTransactionHandle<TRelations extends AnyRelations = AnyRelations> =
  PgAsyncTransaction<PgQueryResultHKT, TRelations>;

/** Accepts either a root PostgreSQL database handle or an active transaction handle. */
export type PgExecutor<TRelations extends AnyRelations = AnyRelations> =
  | PgDatabaseHandle<TRelations>
  | PgTransactionHandle<TRelations>;

export type PgFindManyOptions<TTable extends PgTable> = DialectFindManyOptions<TTable, PgColumn>;
export type PgCursorPaginateOptions<TTable extends PgTable> = DialectCursorPaginateOptions<TTable>;
export type PgBatchInsertOptions = DialectBatchInsertOptions;
export type PgUpsertOptions<TTable extends PgTable> = DialectUpsertOptions<TTable, IndexColumn>;
export type PgUpdateManyBaseOptions<TTable extends PgTable> = DialectUpdateManyBaseOptions<
  TTable,
  PgColumn
>;

const PG_SAFE_BIND_PARAMS = 60_000;

export async function pgCountRows<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where?: SQL,
): Promise<number> {
  const base = db.select({ count: sql<number>`count(*)` }).from(table as PgTable);
  const rows = where ? await base.where(where) : await base;
  return Number(rows[0]?.count ?? 0);
}

export async function pgExistsRow<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where: SQL,
): Promise<boolean> {
  const rows = await db
    .select({ present: sql<number>`1` })
    .from(table as PgTable)
    .where(where)
    .limit(1);
  return rows.length > 0;
}

function buildPgSelectQuery<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
) {
  const base = db.select().from(options.table as PgTable);
  const filtered = options.where ? base.where(options.where) : base;
  const orderList = normalizeOrderBy(options.orderBy);
  return orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;
}

export async function pgFindMany<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
): Promise<InferSelectModel<TTable>[]> {
  const ordered = buildPgSelectQuery(db, options);
  const limited =
    options.limit !== undefined
      ? ordered.limit(clampLimit(options.limit, { defaultLimit: 50, maxLimit: 10_000 }))
      : ordered;
  const offset = normalizeNonNegativeInt(options.offset, 0);
  const finalQuery = offset > 0 ? limited.offset(offset) : limited;
  return (await finalQuery) as unknown as InferSelectModel<TTable>[];
}

export async function pgFindManyAndCount<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
): Promise<{ items: InferSelectModel<TTable>[]; total: number }> {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = normalizeNonNegativeInt(options.offset, 0);
  const ordered = buildPgSelectQuery(db, options);

  // Execute sequentially so callers inside single-connection transactions (pg/PGlite) never interleave.
  const items = (await ordered
    .limit(limit)
    .offset(offset)) as unknown as InferSelectModel<TTable>[];
  const total =
    offset === 0 && items.length < limit
      ? items.length
      : await pgCountRows(db, options.table, options.where);

  return { items, total };
}

export async function pgFindByIds<TTable extends PgTable, C extends TableColumn<TTable>>(
  db: PgExecutor,
  table: TTable,
  idColumn: C,
  ids: readonly NoInfer<C["_"]["data"]>[],
  options: { where?: SQL | undefined; chunkSize?: number | undefined } = {},
): Promise<InferSelectModel<TTable>[]> {
  if (ids.length === 0) return [];
  const results: InferSelectModel<TTable>[] = [];
  for (const chunk of prepareIdChunks(ids, options.chunkSize, PG_SAFE_BIND_PARAMS)) {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    const rows = (await db
      .select()
      .from(table as PgTable)
      .where(condition)) as unknown as InferSelectModel<TTable>[];
    results.push(...rows);
  }
  return results;
}

/**
 * Performs multi-column lexicographic keyset cursor pagination on PostgreSQL.
 */
export async function pgCursorPaginate<TTable extends PgTable>(
  db: PgExecutor,
  options: PgCursorPaginateOptions<TTable>,
): Promise<CursorPage<InferSelectModel<TTable>>> {
  const { limit, where, orderBy } = prepareCursorQuery(options);
  const timestamps = options.orderBy.filter(({ column }) => column.columnType === "PgTimestamp");
  if (timestamps.length) {
    // Keep the original row codecs intact and only use the lossless projection for the cursor.
    const precise = Object.fromEntries(
      timestamps.map(({ key, column }) => [key, sql<string | null>`cast(${column} as text)`]),
    );
    const rows = await db
      .select({ item: options.table as PgTable, precise })
      .from(options.table as PgTable)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit + 1);
    const page = windowPage(rows, limit, options, ({ item, precise: values }) =>
      encodeCursor(extractKeysetCursor({ ...item, ...values }, options.orderBy)),
    );
    return { ...page, items: page.items.map(({ item }) => item as InferSelectModel<TTable>) };
  }
  const base = db.select().from(options.table as PgTable);
  const filtered = where ? base.where(where) : base;
  const rows = (await filtered
    .orderBy(...orderBy)
    .limit(limit + 1)) as unknown as InferSelectModel<TTable>[];
  return finalizeCursorPage(rows, limit, options);
}

/**
 * Inserts rows in safely sized chunks (respecting PostgreSQL's 65,535 bind parameter limit).
 * Skips redundant BEGIN/COMMIT transaction round-trips when all rows fit in a single chunk.
 */
export async function pgBatchInsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgBatchInsertOptions = {},
): Promise<{ insertedChunks: number; totalRows: number; affectedRows?: number }> {
  let affectedRows = 0;
  if (rows.length === 0)
    return { insertedChunks: 0, totalRows: 0, ...(options.countAffected ? { affectedRows } : {}) };
  const chunks = prepareBatchChunks(table, rows, options.chunkSize, PG_SAFE_BIND_PARAMS);

  const insertChunk = async (exec: PgExecutor, chunk: readonly InferInsertModel<TTable>[]) => {
    const insert = exec.insert(table).values(chunk as never);
    const result = await (options.onConflictDoNothing ? insert.onConflictDoNothing() : insert);
    if (options.countAffected) affectedRows += extractAffectedRowCount(result);
  };

  if (chunks.length === 1) {
    await insertChunk(db, chunks.items);
  } else {
    await db.transaction(async (tx) => {
      for (const chunk of chunks) await insertChunk(tx, chunk);
    });
  }

  return {
    insertedChunks: chunks.length,
    totalRows: rows.length,
    ...(options.countAffected ? { affectedRows } : {}),
  };
}

/**
 * Performs single or bulk PostgreSQL upsert (`ON CONFLICT DO UPDATE`) updating all non-excluded columns.
 * Pass `returning: false` for bulk sync workloads to avoid serializing all rows over the wire.
 */
export async function pgUpsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgUpsertOptions<TTable> & { returning: false },
): Promise<number>;
export async function pgUpsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgUpsertOptions<TTable> & { returning?: true | undefined },
): Promise<InferSelectModel<TTable>[]>;
export async function pgUpsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgUpsertOptions<TTable> & { returning?: boolean | undefined },
): Promise<InferSelectModel<TTable>[] | number> {
  const shouldReturn = options.returning !== false;
  if (rows.length === 0) return shouldReturn ? [] : 0;

  const plans = prepareUpsertPlan(table, rows, options, PG_SAFE_BIND_PARAMS);

  const execChunk = async (
    { setColumns, hasUpdateColumns, setWhere }: (typeof plans)[number],
    exec: PgExecutor,
    chunk: readonly InferInsertModel<TTable>[],
  ): Promise<InferSelectModel<TTable>[] | number> => {
    const baseInsert = exec.insert(table).values(chunk as never);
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
      ? ((await conflictQuery.returning()) as unknown as InferSelectModel<TTable>[])
      : extractAffectedRowCount(await conflictQuery);
  };

  if (plans.length === 1 && plans[0]!.chunks.length === 1)
    return execChunk(plans[0]!, db, plans[0]!.chunks.items);

  const returned: InferSelectModel<TTable>[] = [];
  let affected = 0;
  await db.transaction(async (tx) => {
    for (const plan of plans)
      for (const chunk of plan.chunks) {
        const res = await execChunk(plan, tx, chunk);
        if (shouldReturn) returned.push(...(res as InferSelectModel<TTable>[]));
        else affected += res as number;
      }
  });
  return shouldReturn ? returned : affected;
}

export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning: true },
): Promise<InferSelectModel<TTable>[]>;
export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning?: false | undefined },
): Promise<number>;
export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning?: boolean | undefined },
): Promise<number | InferSelectModel<TTable>[]> {
  const where = requireWriteWhere(options.where);
  if (Object.keys(options.set).length === 0) return options.returning ? [] : 0;

  let effectiveWhere = where;
  if (options.limit !== undefined) {
    const { idColumn } = options;
    if (!idColumn) throw new Error("pgUpdateMany requires `idColumn` when `limit` is specified.");
    const cap = normalizeNonNegativeInt(options.limit, 0);
    if (cap === 0) return options.returning ? [] : 0;
    const orderList = normalizeOrderBy(options.orderBy);
    const ids = db
      .select({ id: idColumn })
      .from(table as PgTable)
      .where(where);
    const ordered = orderList.length ? ids.orderBy(...orderList) : ids;
    // Keep the predicate on the outer update as well, so changed rows are rechecked.
    effectiveWhere = whereAll(inArray(idColumn, ordered.limit(cap)), where)!;
  }

  const query = db
    .update(table)
    .set(options.set as never)
    .where(effectiveWhere);
  return options.returning
    ? ((await query.returning()) as unknown as InferSelectModel<TTable>[])
    : extractAffectedRowCount(await query);
}

export async function pgDeleteByIds<TTable extends PgTable, C extends TableColumn<TTable>>(
  db: PgExecutor,
  table: TTable,
  idColumn: C,
  ids: readonly NoInfer<C["_"]["data"]>[],
  options: { where?: SQL | undefined; chunkSize?: number | undefined } = {},
): Promise<number> {
  if (ids.length === 0) return 0;
  const chunks = prepareIdChunks(ids, options.chunkSize, PG_SAFE_BIND_PARAMS);

  const deleteChunk = async (exec: PgExecutor, chunk: readonly C["_"]["data"][]) => {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    return extractAffectedRowCount(await exec.delete(table).where(condition));
  };

  if (chunks.length === 1) return deleteChunk(db, chunks.items);

  let deleted = 0;
  await db.transaction(async (tx) => {
    for (const chunk of chunks) deleted += await deleteChunk(tx, chunk);
  });
  return deleted;
}

export async function pgDeleteWhere<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where: SQL,
): Promise<number> {
  return extractAffectedRowCount(await db.delete(table).where(requireWriteWhere(where)));
}

/**
 * Runs `fn` inside a PostgreSQL transaction guarded by a transaction-scoped advisory lock
 * (`pg_advisory_xact_lock(hashtextextended($1, 0))`). Automatically released on commit or rollback.
 */
export async function pgWithAdvisoryLock<T>(
  db: PgExecutor,
  lockKey: string,
  fn: (tx: PgTransactionHandle) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${lockKey} AS text), 0))`,
    );
    return fn(tx);
  });
}

/**
 * Non-blocking variant of `pgWithAdvisoryLock` using `pg_try_advisory_xact_lock`.
 * Returns `{ acquired: false }` immediately if another session currently holds the lock.
 */
export async function pgTryWithAdvisoryLock<T>(
  db: PgExecutor,
  lockKey: string,
  fn: (tx: PgTransactionHandle) => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(hashtextextended(CAST(${lockKey} AS text), 0)) AS locked`,
    );
    const rows = Array.isArray(res)
      ? (res as Array<{ locked?: unknown }>)
      : ((res as { rows?: Array<{ locked?: unknown }> }).rows ?? []);
    if (!rows[0]?.locked) return { acquired: false as const };
    return { acquired: true as const, value: await fn(tx) };
  });
}

/** Claim a bounded set inside an existing transaction. Process and mark rows before commit. */
export async function pgFindForUpdate<T extends PgTable>(
  tx: PgTransactionHandle,
  options: PgFindManyOptions<T> & { skipLocked?: boolean; noWait?: boolean },
): Promise<InferSelectModel<T>[]> {
  if (options.skipLocked && options.noWait) throw new TypeError("Choose skipLocked or noWait");
  const lock = options.skipLocked
    ? { skipLocked: true as const }
    : options.noWait
      ? { noWait: true as const }
      : {};
  return (await buildPgSelectQuery(tx, options)
    .limit(clampLimit(options.limit, { defaultLimit: 50, maxLimit: 10000 }))
    .offset(normalizeNonNegativeInt(options.offset, 0))
    .for("update", lock)) as unknown as InferSelectModel<T>[];
}
