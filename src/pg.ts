import {
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  sql,
  type Column,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Options, type PostgresType, type Sql } from "postgres";
import { DbNotFoundError } from "./errors.js";
import {
  buildCursorPage,
  buildOffsetPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
  type OffsetPage,
} from "./pagination.js";
import { withDbRetry, type DbRetryOptions } from "./retry.js";
import {
  assertSafeSqlType,
  buildKeysetCursor,
  chunkArray,
  computeSafeBatchSize,
  conflictUpdateColumns,
  extractKeysetCursor,
  resolveTableColumnKey,
  whereAll,
  type KeysetColumnSpec,
} from "./sql.js";

export type PgDatabaseHandle = PostgresJsDatabase;
export type PgTransactionHandle = Parameters<Parameters<PgDatabaseHandle["transaction"]>[0]>[0];
export type PgExecutor = PgDatabaseHandle | PgTransactionHandle;

const PG_SAFE_BIND_PARAMS = 60_000;

export interface CreatePgClientOptions {
  /** Connection string (e.g. `process.env.DATABASE_URL`). */
  url: string;
  /** Max pooled connections (default: 10). */
  maxConnections?: number;
  /** Idle connection timeout in seconds (default: 20). */
  idleTimeoutSeconds?: number;
  /** Connect timeout in seconds (default: 10). */
  connectTimeoutSeconds?: number;
  /** Enable prepared statements (default: true; set false for PgBouncer transaction pooling). */
  prepare?: boolean;
  /** Additional raw postgres.js options. */
  postgresOptions?: Options<Record<string, PostgresType>>;
}

export interface PgClient {
  readonly db: PgDatabaseHandle;
  readonly sql: Sql;
  /** Executes controlled SQL migrations from a Drizzle Kit migrations folder. */
  migrate(migrationsFolder: string): Promise<void>;
  /** Lightweight `SELECT 1` liveness probe returning latency in ms. */
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;
  /** Executes a transaction with optional automatic retry on 40001/40P01 conflicts. */
  transaction<T>(
    fn: (tx: PgTransactionHandle) => Promise<T>,
    retryOptions?: DbRetryOptions,
  ): Promise<T>;
  /** Gracefully closes the underlying postgres.js pool. */
  close(timeoutSeconds?: number): Promise<void>;
}

export function createPgClient(options: CreatePgClientOptions): PgClient {
  const client = postgres(options.url, {
    max: options.maxConnections ?? 10,
    idle_timeout: options.idleTimeoutSeconds ?? 20,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    prepare: options.prepare ?? true,
    ...options.postgresOptions,
  });

  const db = drizzle({ client });

  return {
    db,
    sql: client,
    async migrate(migrationsFolder: string) {
      await migrate(db, { migrationsFolder });
    },
    async healthCheck() {
      const started = performance.now();
      await db.execute(sql`SELECT 1`);
      return {
        ok: true,
        latencyMs: Number((performance.now() - started).toFixed(2)),
      };
    },
    async transaction(fn, retryOptions) {
      return withDbRetry(() => db.transaction(fn), retryOptions);
    },
    async close(timeoutSeconds = 5) {
      await client.end({ timeout: timeoutSeconds });
    },
  };
}

// --- PostgreSQL Dialect SQL Expressions ---

/**
 * Builds a typed PostgreSQL `CAST(expr AS <pgType>)` SQL expression.
 */
export function pgCast<T = unknown>(expr: SQLWrapper, pgType: string): SQL<T> {
  const safeType = assertSafeSqlType(pgType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}

/**
 * Builds a typed PostgreSQL `CONCAT(...)` SQL expression (NULL-safe).
 */
export function pgConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const parts = exprs.map((e) => (typeof e === "string" ? sql`CAST(${e} AS text)` : sql`${e}`));
  return sql<string>`CONCAT(${sql.join(parts, sql`, `)})`;
}

/**
 * Builds a typed PostgreSQL `row_to_json(tableOrExpr)` SQL expression.
 */
export function pgRowToJson<T = Record<string, unknown>>(
  tableOrExpr: PgTable | SQLWrapper,
): SQL<T> {
  return sql<T>`row_to_json(${tableOrExpr})`;
}

/**
 * Builds a typed PostgreSQL `jsonb_build_object(...)` SQL expression.
 */
export function pgJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<{ [K in keyof TShape]: unknown }> {
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql`'{}'::jsonb` as SQL<{ [K in keyof TShape]: unknown }>;
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    const escapedKey = key.replaceAll("'", "''");
    args.push(sql.raw(`'${escapedKey}'`), sql`${expr}`);
  }
  return sql`jsonb_build_object(${sql.join(args, sql`, `)})` as SQL<{
    [K in keyof TShape]: unknown;
  }>;
}

/**
 * Builds a typed PostgreSQL `coalesce(json_agg(expr), '[]'::json)` expression.
 */
export function pgJsonAgg<TItem>(expr: SQL<TItem>): SQL<TItem[]> {
  return sql<TItem[]>`coalesce(json_agg(${expr}), '[]'::json)`;
}

/**
 * Builds a typed PostgreSQL `coalesce(jsonb_agg(expr), '[]'::jsonb)` expression.
 */
export function pgJsonbAgg<TItem>(expr: SQL<TItem>): SQL<TItem[]> {
  return sql<TItem[]>`coalesce(jsonb_agg(${expr}), '[]'::jsonb)`;
}

/**
 * PostgreSQL 18 native `uuidv7()` SQL expression.
 */
export function pgUuidV7(): SQL<string> {
  return sql<string>`uuidv7()`;
}

// --- PostgreSQL High-Level Query, Cursor, Batch, Upsert, Update & Delete Helpers ---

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

function normalizeOrderBy(
  orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[],
): (SQL | PgColumn)[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as SQL | PgColumn];
}

export async function pgFindManyAndCount<TTable extends PgTable>(
  db: PgExecutor,
  options: PgFindManyOptions<TTable>,
): Promise<{ items: InferSelectModel<TTable>[]; total: number }> {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const query = db.select().from(options.table as PgTable);
  const filtered = options.where ? query.where(options.where) : query;
  const orderList = normalizeOrderBy(options.orderBy);
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  const [rawItems, total] = await Promise.all([
    ordered.limit(limit).offset(offset),
    pgCountRows(db, options.table, options.where),
  ]);

  return { items: rawItems as unknown as InferSelectModel<TTable>[], total };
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

  await db.transaction(async (tx) => {
    for (const chunk of chunks) {
      const insert = tx.insert(table).values(chunk as never);
      if (options.onConflictDoNothing) {
        await insert.onConflictDoNothing();
      } else {
        await insert;
      }
    }
  });

  return { insertedChunks: chunks.length, totalRows: rows.length };
}

export interface PgUpsertOptions<TTable extends PgTable> {
  target: IndexColumn | IndexColumn[];
  excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[];
  chunkSize?: number;
}

/**
 * Performs single or bulk PostgreSQL upsert (`ON CONFLICT DO UPDATE`) updating all non-excluded columns.
 */
export async function pgUpsert<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: PgUpsertOptions<TTable>,
): Promise<InferSelectModel<TTable>[]> {
  if (rows.length === 0) return [];
  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, PG_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);
  const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
  const hasUpdateColumns = Object.keys(setColumns).length > 0;

  const returned: InferSelectModel<TTable>[] = [];
  await db.transaction(async (tx) => {
    for (const chunk of chunks) {
      const baseInsert = tx.insert(table).values(chunk as never);
      const batch = (await (
        hasUpdateColumns
          ? baseInsert.onConflictDoUpdate({
              target: options.target,
              set: setColumns as never,
            })
          : baseInsert.onConflictDoNothing({ target: options.target })
      ).returning()) as unknown as InferSelectModel<TTable>[];
      returned.push(...batch);
    }
  });

  return returned;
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
  let effectiveWhere: SQL = options.where;

  if (options.limit !== undefined) {
    if (!options.idColumn) {
      throw new Error("pgUpdateMany requires `idColumn` when `limit` is specified.");
    }
    const cap = Math.max(0, Math.floor(options.limit));
    if (cap === 0) {
      return options.returning ? [] : 0;
    }
    const orderList = normalizeOrderBy(options.orderBy);
    const idQuery = db
      .select({ id: options.idColumn })
      .from(table as PgTable)
      .where(options.where);
    const orderedIds = orderList.length > 0 ? idQuery.orderBy(...orderList) : idQuery;
    const targetRows = await orderedIds.limit(cap);
    const ids = targetRows.map((r) => r.id);
    if (ids.length === 0) {
      return options.returning ? [] : 0;
    }
    effectiveWhere = inArray(options.idColumn, ids as never[]);
  }

  if (options.returning) {
    return (await db
      .update(table)
      .set(options.set as never)
      .where(effectiveWhere)
      .returning()) as unknown as InferSelectModel<TTable>[];
  }

  const rows = await db
    .update(table)
    .set(options.set as never)
    .where(effectiveWhere)
    .returning({ _updated: sql<number>`1` });
  return rows.length;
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

  let deleted = 0;
  await db.transaction(async (tx) => {
    for (const chunk of chunks) {
      const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
      const rows = await tx
        .delete(table)
        .where(condition)
        .returning({ _deleted: sql<number>`1` });
      deleted += rows.length;
    }
  });
  return deleted;
}

export async function pgDeleteWhere<TTable extends PgTable>(
  db: PgExecutor,
  table: TTable,
  where: SQL,
): Promise<number> {
  const rows = await db
    .delete(table)
    .where(where)
    .returning({ _deleted: sql<number>`1` });
  return rows.length;
}

// --- Lightweight Typed PostgreSQL Repository Factory ---

export interface PgReadOptions {
  /** Include soft-deleted rows when `deletedAtColumn` is configured (default: false). */
  includeDeleted?: boolean;
}

export interface PgRepositoryOptions<
  TTable extends PgTable,
  TIdColumn extends IndexColumn & PgColumn,
> {
  idColumn: TIdColumn;
  idKey?: keyof TTable["_"]["columns"];
  /** Optional `updated_at` column automatically stamped on update & upsert when omitted. */
  updatedAtColumn?: PgColumn;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: PgColumn;
  /** Clock provider for `updatedAtColumn` / `deletedAtColumn` (default: `() => new Date()`). */
  now?: () => Date | string | number;
}

export interface PgRepository<TTable extends PgTable, TId = string> {
  readonly db: PgExecutor;
  readonly table: TTable;
  /** Returns a repository handle bound to the given Drizzle transaction. */
  withTx(tx: PgExecutor): this;
  /** Extends the repository with custom domain methods that automatically preserve `withTx()`. */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: PgRepository<TTable, TId>) => TExtra,
  ): PgRepository<TTable, TId> & TExtra;
  findById(id: TId, options?: PgReadOptions): Promise<InferSelectModel<TTable> | null>;
  findByIdOrThrow(
    id: TId,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  findByIds(
    ids: readonly TId[],
    options?: PgReadOptions & { chunkSize?: number },
  ): Promise<InferSelectModel<TTable>[]>;
  findOne(where: SQL, options?: PgReadOptions): Promise<InferSelectModel<TTable> | null>;
  findOneOrThrow(
    where: SQL,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  findMany(
    options?: Omit<PgFindManyOptions<TTable>, "table"> & PgReadOptions,
  ): Promise<InferSelectModel<TTable>[]>;
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: PgFindManyOptions<TTable>["orderBy"];
    includeDeleted?: boolean;
  }): Promise<OffsetPage<InferSelectModel<TTable>>>;
  cursorPaginate(options: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null;
    limit?: number;
    where?: SQL;
    includeDeleted?: boolean;
  }): Promise<CursorPage<InferSelectModel<TTable>>>;
  count(where?: SQL, options?: PgReadOptions): Promise<number>;
  exists(where: SQL, options?: PgReadOptions): Promise<boolean>;
  insert(row: InferInsertModel<TTable>): Promise<InferSelectModel<TTable>>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: PgBatchInsertOptions,
  ): Promise<{ insertedChunks: number; totalRows: number }>;
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<PgUpsertOptions<TTable>>,
  ): Promise<InferSelectModel<TTable>[]>;
  updateById(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: PgReadOptions,
  ): Promise<InferSelectModel<TTable> | null>;
  updateByIdOrThrow(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: PgReadOptions & { message?: string },
  ): Promise<InferSelectModel<TTable>>;
  updateMany(
    options: Omit<PgUpdateManyBaseOptions<TTable>, "idColumn"> &
      PgReadOptions & { returning: true },
  ): Promise<InferSelectModel<TTable>[]>;
  updateMany(
    options: Omit<PgUpdateManyBaseOptions<TTable>, "idColumn"> &
      PgReadOptions & { returning?: false },
  ): Promise<number>;
  deleteById(id: TId): Promise<boolean>;
  deleteByIds(ids: readonly TId[], options?: { chunkSize?: number }): Promise<number>;
  deleteWhere(where: SQL): Promise<number>;
  softDeleteById(id: TId): Promise<InferSelectModel<TTable> | null>;
  restoreById(id: TId): Promise<InferSelectModel<TTable> | null>;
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

  const idKey = options.idKey ?? resolveTableColumnKey(table, options.idColumn);
  const updatedAtKey = options.updatedAtColumn
    ? resolveTableColumnKey(table, options.updatedAtColumn)
    : undefined;
  const deletedAtKey = options.deletedAtColumn
    ? resolveTableColumnKey(table, options.deletedAtColumn)
    : undefined;
  const getNow = options.now ?? (() => new Date());

  const applySoftDeleteFilter = (
    where: SQL | undefined,
    includeDeleted?: boolean,
  ): SQL | undefined => {
    if (!options.deletedAtColumn || includeDeleted) return where;
    return whereAll(where, isNull(options.deletedAtColumn));
  };

  const stampUpdatedAt = (patch: Record<string, unknown>): Record<string, unknown> => {
    if (!updatedAtKey || (updatedAtKey as string) in patch) {
      return patch;
    }
    return { ...patch, [updatedAtKey]: getNow() };
  };

  function buildRepo<TExtra extends Record<string, unknown>>(
    executor: PgExecutor,
    extensions: ReadonlyArray<(base: PgRepository<TTable, TId>) => Record<string, unknown>>,
  ): PgRepository<TTable, TId> & TExtra {
    const base: PgRepository<TTable, TId> = {
      db: executor,
      table,
      withTx(tx: PgExecutor) {
        return buildRepo<TExtra>(tx, extensions) as unknown as typeof this;
      },
      extend<TNext extends Record<string, unknown>>(
        factory: (current: PgRepository<TTable, TId>) => TNext,
      ) {
        return buildRepo<TExtra & TNext>(executor, [...extensions, factory]);
      },
      async findById(id: TId, readOpts?: PgReadOptions): Promise<TSelect | null> {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = (await executor
          .select()
          .from(table as PgTable)
          .where(condition)
          .limit(1)) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async findByIdOrThrow(
        id: TId,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const found = await base.findById(id, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return found;
      },
      findByIds(ids: readonly TId[], readOpts?: PgReadOptions & { chunkSize?: number }) {
        const softFilter = applySoftDeleteFilter(undefined, readOpts?.includeDeleted);
        return pgFindByIds(executor, table, options.idColumn, ids, {
          ...(softFilter ? { where: softFilter } : {}),
          ...(readOpts?.chunkSize !== undefined ? { chunkSize: readOpts.chunkSize } : {}),
        });
      },
      async findOne(where: SQL, readOpts?: PgReadOptions): Promise<TSelect | null> {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted);
        const rows = (await executor
          .select()
          .from(table as PgTable)
          .where(condition)
          .limit(1)) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async findOneOrThrow(
        where: SQL,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const found = await base.findOne(where, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? "Record not found");
        }
        return found;
      },
      async findMany(queryOpts = {}): Promise<TSelect[]> {
        const { includeDeleted, where, ...rest } = queryOpts;
        const effectiveWhere = applySoftDeleteFilter(where, includeDeleted);
        const { items } = await pgFindManyAndCount(executor, {
          table,
          ...rest,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
        return items;
      },
      async paginate(pageOpts): Promise<OffsetPage<TSelect>> {
        const page = Math.max(1, Math.floor(pageOpts.page));
        const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
        const effectiveWhere = applySoftDeleteFilter(pageOpts.where, pageOpts.includeDeleted);
        const { items, total } = await pgFindManyAndCount(executor, {
          table,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
          ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        });
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate(cursorOpts): Promise<CursorPage<TSelect>> {
        const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
        return pgCursorPaginate(executor, {
          table,
          orderBy: cursorOpts.orderBy,
          ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
          ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      count(where?: SQL, readOpts?: PgReadOptions) {
        return pgCountRows(executor, table, applySoftDeleteFilter(where, readOpts?.includeDeleted));
      },
      exists(where: SQL, readOpts?: PgReadOptions) {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted)!;
        return pgExistsRow(executor, table, condition);
      },
      async insert(row: TInsert): Promise<TSelect> {
        const rows = (await executor
          .insert(table)
          .values(row as never)
          .returning()) as unknown as TSelect[];
        return rows[0]!;
      },
      batchInsert(rows, batchOpts) {
        return pgBatchInsert(executor, table, rows, batchOpts);
      },
      upsert(rows, upsertOpts = {}) {
        const stampedRows = updatedAtKey
          ? rows.map((row) => stampUpdatedAt(row as Record<string, unknown>) as TInsert)
          : rows;
        return pgUpsert(executor, table, stampedRows, {
          target: upsertOpts.target ?? options.idColumn,
          excludeFromUpdate: upsertOpts.excludeFromUpdate ?? [idKey],
          ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
        });
      },
      async updateById(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: PgReadOptions,
      ): Promise<TSelect | null> {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = (await executor
          .update(table)
          .set(stampUpdatedAt(patch as Record<string, unknown>) as never)
          .where(condition)
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async updateByIdOrThrow(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: PgReadOptions & { message?: string },
      ): Promise<TSelect> {
        const updated = await base.updateById(id, patch, readOpts);
        if (!updated) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return updated;
      },
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number;
        orderBy?: SQL | PgColumn | readonly (SQL | PgColumn)[];
        includeDeleted?: boolean;
        returning?: boolean;
      }): Promise<never> {
        const effectiveWhere = applySoftDeleteFilter(updateOpts.where, updateOpts.includeDeleted)!;
        const stampedSet = stampUpdatedAt(updateOpts.set as Record<string, unknown>);
        return pgUpdateMany(executor, table, {
          where: effectiveWhere,
          set: stampedSet,
          idColumn: options.idColumn,
          ...(updateOpts.limit !== undefined ? { limit: updateOpts.limit } : {}),
          ...(updateOpts.orderBy ? { orderBy: updateOpts.orderBy } : {}),
          ...(updateOpts.returning ? { returning: true as const } : { returning: false as const }),
        } as never) as Promise<never>;
      },
      async deleteById(id: TId): Promise<boolean> {
        const rows = await executor
          .delete(table)
          .where(eq(options.idColumn, id))
          .returning({ id: options.idColumn });
        return rows.length > 0;
      },
      deleteByIds(ids: readonly TId[], delOpts?: { chunkSize?: number }) {
        return pgDeleteByIds(executor, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where: SQL) {
        return pgDeleteWhere(executor, table, where);
      },
      async softDeleteById(id: TId): Promise<TSelect | null> {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "softDeleteById requires `deletedAtColumn` to be configured on createPgRepository.",
          );
        }
        const nowVal = getNow();
        const patch: Record<string, unknown> = { [deletedAtKey]: nowVal };
        if (updatedAtKey) patch[updatedAtKey as string] = nowVal;
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNull(options.deletedAtColumn)))
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
      async restoreById(id: TId): Promise<TSelect | null> {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "restoreById requires `deletedAtColumn` to be configured on createPgRepository.",
          );
        }
        const patch: Record<string, unknown> = { [deletedAtKey]: null };
        if (updatedAtKey) patch[updatedAtKey as string] = getNow();
        const rows = (await executor
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNotNull(options.deletedAtColumn)))
          .returning()) as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    let combined = base as PgRepository<TTable, TId> & Record<string, unknown>;
    for (const ext of extensions) {
      const extra = ext(combined);
      combined = Object.assign(combined, extra);
    }
    return combined as PgRepository<TTable, TId> & TExtra;
  }

  return buildRepo(db, []);
}
