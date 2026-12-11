import {
  getTableColumns,
  inArray,
  sql,
  type Column,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  buildCursorPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
} from "../core/pagination.js";
import { extractAffectedRowCount } from "../core/rows.js";
import { conflictUpdateColumns } from "../sql/columns.js";
import { whereAll } from "../sql/conditions.js";
import { buildKeysetCursor, extractKeysetCursor, type KeysetColumnSpec } from "../sql/cursor.js";
import { chunkArray, computeSafeBatchSize } from "../sql/utils.js";
import type { PgExecutor, PgTransactionHandle } from "./types.js";

const PG_SAFE_BIND_PARAMS = 60_000;

export function normalizePgOrderBy(
  orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[],
): (SQL | PgColumn)[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as SQL | PgColumn];
}

export async function pgCountRows<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where?: SQL,
): Promise<number> {
  const base = db.select({ count: sql<number>`count(*)::int` }).from(table as PgTable);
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

export interface PgFindManyOptions<TTable extends PgTable> {
  table: TTable;
  where?: SQL;
  orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[];
  limit?: number;
  offset?: number;
}

export async function pgFindMany<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
): Promise<InferSelectModel<TTable>[]> {
  const base = db.select().from(options.table as PgTable);
  const filtered = options.where ? base.where(options.where) : base;
  const orderList = normalizePgOrderBy(options.orderBy);
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;
  const limited =
    options.limit !== undefined
      ? ordered.limit(clampLimit(options.limit, { defaultLimit: 50, maxLimit: 10_000 }))
      : ordered;
  const offset =
    options.offset !== undefined && Number.isFinite(options.offset)
      ? Math.max(0, Math.floor(options.offset))
      : undefined;
  const finalQuery = offset !== undefined && offset > 0 ? limited.offset(offset) : limited;
  return (await finalQuery) as unknown as InferSelectModel<TTable>[];
}

export async function pgFindManyAndCount<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
): Promise<{ items: InferSelectModel<TTable>[]; total: number }> {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;

  const query = db.select().from(options.table as PgTable);
  const filtered = options.where ? query.where(options.where) : query;
  const orderList = normalizePgOrderBy(options.orderBy);
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  // Execute sequentially so callers inside single-connection transactions (pg/PGlite) never interleave.
  const rawItems = await ordered.limit(limit).offset(offset);
  const items = rawItems as unknown as InferSelectModel<TTable>[];
  const total =
    offset === 0 && items.length < limit
      ? items.length
      : await pgCountRows(db, options.table, options.where);

  return { items, total };
}

export async function pgFindByIds<TTable extends PgTable, TId>(
  db: PgExecutor,
  table: TTable,
  idColumn: Column,
  ids: readonly TId[],
  options: { where?: SQL; chunkSize?: number } = {},
): Promise<InferSelectModel<TTable>[]> {
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  const chunkSize = options.chunkSize ?? PG_SAFE_BIND_PARAMS;
  const chunks = chunkArray(uniqueIds, chunkSize);

  const results: InferSelectModel<TTable>[] = [];
  for (const chunk of chunks) {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    const rows = (await db
      .select()
      .from(table as PgTable)
      .where(condition)) as unknown as InferSelectModel<TTable>[];
    results.push(...rows);
  }
  return results;
}

export interface PgCursorPaginateOptions<TTable extends PgTable> {
  table: TTable;
  orderBy: readonly KeysetColumnSpec[];
  cursor?: string | null;
  limit?: number;
  where?: SQL;
}

/**
 * Performs multi-column lexicographic keyset cursor pagination on PostgreSQL.
 */
export async function pgCursorPaginate<TTable extends PgTable>(
  db: PgExecutor,
  options: PgCursorPaginateOptions<TTable>,
): Promise<CursorPage<InferSelectModel<TTable>>> {
  const limit = clampLimit(options.limit, { defaultLimit: 25, maxLimit: 200 });
  const decoded = decodeCursor(options.cursor);
  const keyset = buildKeysetCursor(options.orderBy, decoded);
  const combinedWhere = whereAll(options.where, keyset.where);

  const base = db.select().from(options.table as PgTable);
  const filtered = combinedWhere ? base.where(combinedWhere) : base;
  const rows = (await filtered
    .orderBy(...keyset.orderBy)
    .limit(limit + 1)) as unknown as InferSelectModel<TTable>[];

  return buildCursorPage(rows, limit, (item) =>
    encodeCursor(extractKeysetCursor(item as Record<string, unknown>, options.orderBy)),
  );
}

export interface PgBatchInsertOptions {
  chunkSize?: number;
  onConflictDoNothing?: boolean;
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
): Promise<{ insertedChunks: number; totalRows: number }> {
  if (rows.length === 0) {
    return { insertedChunks: 0, totalRows: 0 };
  }
  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, PG_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);

  const insertChunk = async (exec: PgExecutor, chunk: readonly InferInsertModel<TTable>[]) => {
    const insert = exec.insert(table).values(chunk as never);
    if (options.onConflictDoNothing) {
      await insert.onConflictDoNothing();
    } else {
      await insert;
    }
  };

  if (chunks.length === 1) {
    await insertChunk(db, chunks[0]!);
  } else {
    await db.transaction(async (tx) => {
      for (const chunk of chunks) {
        await insertChunk(tx, chunk);
      }
    });
  }

  return { insertedChunks: chunks.length, totalRows: rows.length };
}

export interface PgUpsertOptions<TTable extends PgTable> {
  target: IndexColumn | IndexColumn[];
  excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[];
  chunkSize?: number;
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
  options: PgUpsertOptions<TTable> & { returning?: true },
): Promise<InferSelectModel<TTable>[]>;
export async function pgUpsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgUpsertOptions<TTable> & { returning?: boolean },
): Promise<InferSelectModel<TTable>[] | number> {
  const shouldReturn = options.returning !== false;
  if (rows.length === 0) return shouldReturn ? [] : 0;

  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, PG_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);
  const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
  const hasUpdateColumns = Object.keys(setColumns).length > 0;

  const execChunk = async (
    exec: PgExecutor,
    chunk: readonly InferInsertModel<TTable>[],
  ): Promise<InferSelectModel<TTable>[] | number> => {
    const baseInsert = exec.insert(table).values(chunk as never);
    const conflictQuery = hasUpdateColumns
      ? baseInsert.onConflictDoUpdate({
          target: options.target,
          set: setColumns as never,
        })
      : baseInsert.onConflictDoNothing({ target: options.target });

    if (shouldReturn) {
      return (await conflictQuery.returning()) as unknown as InferSelectModel<TTable>[];
    }
    return extractAffectedRowCount(await conflictQuery);
  };

  if (chunks.length === 1) {
    return execChunk(db, chunks[0]!);
  }

  if (shouldReturn) {
    const returned: InferSelectModel<TTable>[] = [];
    await db.transaction(async (tx) => {
      for (const chunk of chunks) {
        returned.push(...((await execChunk(tx, chunk)) as InferSelectModel<TTable>[]));
      }
    });
    return returned;
  }

  let affected = 0;
  await db.transaction(async (tx) => {
    for (const chunk of chunks) {
      affected += (await execChunk(tx, chunk)) as number;
    }
  });
  return affected;
}

export interface PgUpdateManyBaseOptions<TTable extends PgTable> {
  where: SQL;
  set: Partial<InferInsertModel<TTable>> | Record<string, unknown>;
  /** Optional row cap; requires `idColumn` when specified. */
  limit?: number;
  orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[];
  idColumn?: PgColumn;
}

export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning: true },
): Promise<InferSelectModel<TTable>[]>;
export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning?: false },
): Promise<number>;
export async function pgUpdateMany<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  options: PgUpdateManyBaseOptions<TTable> & { returning?: boolean },
): Promise<number | InferSelectModel<TTable>[]> {
  if (Object.keys(options.set).length === 0) {
    return options.returning ? [] : 0;
  }

  if (options.limit !== undefined) {
    if (!options.idColumn) {
      throw new Error("pgUpdateMany requires `idColumn` when `limit` is specified.");
    }
    const idColumn = options.idColumn;
    const cap = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : 0;
    if (cap === 0) {
      return options.returning ? [] : 0;
    }

    return db.transaction(async (tx) => {
      const orderList = normalizePgOrderBy(options.orderBy);
      const idQuery = tx
        .select({ id: idColumn })
        .from(table as PgTable)
        .where(options.where);
      const orderedIds = orderList.length > 0 ? idQuery.orderBy(...orderList) : idQuery;
      const targetRows = await orderedIds.limit(cap);
      const ids = targetRows.map((r) => r.id);
      if (ids.length === 0) {
        return options.returning ? [] : 0;
      }
      // Re-verify options.where inside the transaction to prevent TOCTOU updates.
      const effectiveWhere = whereAll(inArray(idColumn, ids as never[]), options.where)!;
      if (options.returning) {
        return (await tx
          .update(table)
          .set(options.set as never)
          .where(effectiveWhere)
          .returning()) as unknown as InferSelectModel<TTable>[];
      }
      return extractAffectedRowCount(
        await tx
          .update(table)
          .set(options.set as never)
          .where(effectiveWhere),
      );
    });
  }

  if (options.returning) {
    return (await db
      .update(table)
      .set(options.set as never)
      .where(options.where)
      .returning()) as unknown as InferSelectModel<TTable>[];
  }

  return extractAffectedRowCount(
    await db
      .update(table)
      .set(options.set as never)
      .where(options.where),
  );
}

export async function pgDeleteByIds<TTable extends PgTable, TId>(
  db: PgExecutor,
  table: TTable,
  idColumn: Column,
  ids: readonly TId[],
  options: { where?: SQL; chunkSize?: number } = {},
): Promise<number> {
  if (ids.length === 0) return 0;
  const uniqueIds = [...new Set(ids)];
  const chunkSize = options.chunkSize ?? PG_SAFE_BIND_PARAMS;
  const chunks = chunkArray(uniqueIds, chunkSize);

  const deleteChunk = async (exec: PgExecutor, chunk: readonly TId[]) => {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    return extractAffectedRowCount(await exec.delete(table).where(condition));
  };

  if (chunks.length === 1) {
    return deleteChunk(db, chunks[0]!);
  }

  let deleted = 0;
  await db.transaction(async (tx) => {
    for (const chunk of chunks) {
      deleted += await deleteChunk(tx, chunk);
    }
  });
  return deleted;
}

export async function pgDeleteWhere<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where: SQL,
): Promise<number> {
  return extractAffectedRowCount(await db.delete(table).where(where));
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
    const locked = Boolean(rows[0]?.locked);
    if (!locked) {
      return { acquired: false as const };
    }
    const value = await fn(tx);
    return { acquired: true as const, value };
  });
}
