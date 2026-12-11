import {
  getTableColumns,
  inArray,
  sql,
  type Column,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
} from "drizzle-orm";
import type { IndexColumn, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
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
import type { SqliteDatabaseHandle, SqliteTransactionClient } from "./types.js";

const SQLITE_SAFE_BIND_PARAMS = 900;

export function normalizeSqliteOrderBy(
  orderBy?: SQL | SQLiteColumn | readonly (SQL | SQLiteColumn)[],
): (SQL | SQLiteColumn)[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as SQL | SQLiteColumn];
}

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
  const rows = db
    .select({ present: sql<number>`1` })
    .from(table as SQLiteTable)
    .where(where)
    .limit(1)
    .all();
  return rows.length > 0;
}

export interface SqliteFindManyOptions<TTable extends SQLiteTable> {
  table: TTable;
  where?: SQL;
  orderBy?: SQL | SQLiteColumn | readonly (SQL | SQLiteColumn)[];
  limit?: number;
  offset?: number;
}

export function sqliteFindMany<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
): InferSelectModel<TTable>[] {
  const base = db.select().from(options.table as SQLiteTable);
  const filtered = options.where ? base.where(options.where) : base;
  const orderList = normalizeSqliteOrderBy(options.orderBy);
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
  return finalQuery.all() as unknown as InferSelectModel<TTable>[];
}

export function sqliteFindManyAndCount<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
): { items: InferSelectModel<TTable>[]; total: number } {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;

  const query = db.select().from(options.table as SQLiteTable);
  const filtered = options.where ? query.where(options.where) : query;
  const orderList = normalizeSqliteOrderBy(options.orderBy);
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  const items = ordered.limit(limit).offset(offset).all() as unknown as InferSelectModel<TTable>[];
  const total =
    offset === 0 && items.length < limit
      ? items.length
      : sqliteCountRows(db, options.table, options.where);
  return { items, total };
}

export function sqliteFindByIds<TTable extends SQLiteTable, TId>(
  db: SqliteDatabaseHandle,
  table: TTable,
  idColumn: Column,
  ids: readonly TId[],
  options: { where?: SQL; chunkSize?: number } = {},
): InferSelectModel<TTable>[] {
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  const chunkSize = options.chunkSize ?? SQLITE_SAFE_BIND_PARAMS;
  const chunks = chunkArray(uniqueIds, chunkSize);

  const results: InferSelectModel<TTable>[] = [];
  for (const chunk of chunks) {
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

export interface SqliteCursorPaginateOptions<TTable extends SQLiteTable> {
  table: TTable;
  orderBy: readonly KeysetColumnSpec[];
  cursor?: string | null;
  limit?: number;
  where?: SQL;
}

/**
 * Performs multi-column lexicographic keyset cursor pagination on SQLite.
 */
export function sqliteCursorPaginate<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteCursorPaginateOptions<TTable>,
): CursorPage<InferSelectModel<TTable>> {
  const limit = clampLimit(options.limit, { defaultLimit: 25, maxLimit: 200 });
  const decoded = decodeCursor(options.cursor);
  const keyset = buildKeysetCursor(options.orderBy, decoded);
  const combinedWhere = whereAll(options.where, keyset.where);

  const base = db.select().from(options.table as SQLiteTable);
  const filtered = combinedWhere ? base.where(combinedWhere) : base;
  const rows = filtered
    .orderBy(...keyset.orderBy)
    .limit(limit + 1)
    .all() as unknown as InferSelectModel<TTable>[];

  return buildCursorPage(rows, limit, (item) =>
    encodeCursor(extractKeysetCursor(item as Record<string, unknown>, options.orderBy)),
  );
}

export interface SqliteBatchInsertOptions {
  chunkSize?: number;
  onConflictDoNothing?: boolean;
}

/**
 * Inserts rows in safely sized chunks. Skips redundant BEGIN/COMMIT when all rows fit in one chunk.
 */
export function sqliteBatchInsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteBatchInsertOptions = {},
): { insertedChunks: number; totalRows: number } {
  if (rows.length === 0) {
    return { insertedChunks: 0, totalRows: 0 };
  }
  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, SQLITE_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);

  const insertChunk = (chunk: readonly InferInsertModel<TTable>[]) => {
    const insert = client.db.insert(table).values(chunk as never);
    if (options.onConflictDoNothing) {
      insert.onConflictDoNothing().run();
    } else {
      insert.run();
    }
  };

  if (chunks.length === 1) {
    insertChunk(chunks[0]!);
  } else {
    client.transaction(() => {
      for (const chunk of chunks) {
        insertChunk(chunk);
      }
    });
  }

  return { insertedChunks: chunks.length, totalRows: rows.length };
}

export interface SqliteUpsertOptions<TTable extends SQLiteTable> {
  target: IndexColumn | IndexColumn[];
  excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[];
  chunkSize?: number;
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
  options: SqliteUpsertOptions<TTable> & { returning?: true },
): InferSelectModel<TTable>[];
export function sqliteUpsert<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteUpsertOptions<TTable> & { returning?: boolean },
): InferSelectModel<TTable>[] | number {
  const shouldReturn = options.returning !== false;
  if (rows.length === 0) return shouldReturn ? [] : 0;

  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, SQLITE_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);
  const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
  const hasUpdateColumns = Object.keys(setColumns).length > 0;

  const execChunk = (
    chunk: readonly InferInsertModel<TTable>[],
  ): InferSelectModel<TTable>[] | number => {
    const baseInsert = client.db.insert(table).values(chunk as never);
    const conflictQuery = hasUpdateColumns
      ? baseInsert.onConflictDoUpdate({
          target: options.target,
          set: setColumns as never,
        })
      : baseInsert.onConflictDoNothing({ target: options.target });

    if (shouldReturn) {
      return conflictQuery.returning().all() as unknown as InferSelectModel<TTable>[];
    }
    return extractAffectedRowCount(conflictQuery.run());
  };

  if (chunks.length === 1) {
    return execChunk(chunks[0]!);
  }

  if (shouldReturn) {
    const returned: InferSelectModel<TTable>[] = [];
    client.transaction(() => {
      for (const chunk of chunks) {
        returned.push(...(execChunk(chunk) as InferSelectModel<TTable>[]));
      }
    });
    return returned;
  }

  let affected = 0;
  client.transaction(() => {
    for (const chunk of chunks) {
      affected += execChunk(chunk) as number;
    }
  });
  return affected;
}

export interface SqliteUpdateManyBaseOptions<TTable extends SQLiteTable> {
  where: SQL;
  set: Partial<InferInsertModel<TTable>> | Record<string, unknown>;
  /** Optional row cap; requires `idColumn` when specified. */
  limit?: number;
  orderBy?: SQL | SQLiteColumn | readonly (SQL | SQLiteColumn)[];
  idColumn?: SQLiteColumn;
}

export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning: true },
): InferSelectModel<TTable>[];
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: false },
): number;
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteTransactionClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: boolean },
): number | InferSelectModel<TTable>[] {
  if (Object.keys(options.set).length === 0) {
    return options.returning ? [] : 0;
  }

  return client.transaction(() => {
    let effectiveWhere: SQL = options.where;

    if (options.limit !== undefined) {
      if (!options.idColumn) {
        throw new Error("sqliteUpdateMany requires `idColumn` when `limit` is specified.");
      }
      const cap = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : 0;
      if (cap === 0) {
        return options.returning ? [] : 0;
      }
      const orderList = normalizeSqliteOrderBy(options.orderBy);
      const idQuery = client.db
        .select({ id: options.idColumn })
        .from(table as SQLiteTable)
        .where(options.where);
      const orderedIds = orderList.length > 0 ? idQuery.orderBy(...orderList) : idQuery;
      const targetRows = orderedIds.limit(cap).all();
      const ids = targetRows.map((r) => r.id);
      if (ids.length === 0) {
        return options.returning ? [] : 0;
      }
      effectiveWhere = whereAll(inArray(options.idColumn, ids as never[]), options.where)!;
    }

    if (options.returning) {
      return client.db
        .update(table)
        .set(options.set as never)
        .where(effectiveWhere)
        .returning()
        .all() as unknown as InferSelectModel<TTable>[];
    }

    return extractAffectedRowCount(
      client.db
        .update(table)
        .set(options.set as never)
        .where(effectiveWhere)
        .run(),
    );
  });
}

export function sqliteDeleteByIds<TTable extends SQLiteTable, TId>(
  client: SqliteTransactionClient,
  table: TTable,
  idColumn: Column,
  ids: readonly TId[],
  options: { where?: SQL; chunkSize?: number } = {},
): number {
  if (ids.length === 0) return 0;
  const uniqueIds = [...new Set(ids)];
  const chunkSize = options.chunkSize ?? SQLITE_SAFE_BIND_PARAMS;
  const chunks = chunkArray(uniqueIds, chunkSize);

  const deleteChunk = (chunk: readonly TId[]) => {
    const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
    return extractAffectedRowCount(client.db.delete(table).where(condition).run());
  };

  if (chunks.length === 1) {
    return deleteChunk(chunks[0]!);
  }

  let deleted = 0;
  client.transaction(() => {
    for (const chunk of chunks) {
      deleted += deleteChunk(chunk);
    }
  });
  return deleted;
}

export function sqliteDeleteWhere<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  table: TTable,
  where: SQL,
): number {
  return extractAffectedRowCount(db.delete(table).where(where).run());
}
