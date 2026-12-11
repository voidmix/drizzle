import {
  eq,
  getTableColumns,
  sql,
  type Column,
  type InferInsertModel,
  type InferSelectModel,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { IndexColumn, PgTable } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Options, type PostgresType, type Sql } from "postgres";
import { buildOffsetPage, clampLimit, type OffsetPage } from "./pagination.js";
import { withDbRetry, type DbRetryOptions } from "./retry.js";
import { chunkArray, computeSafeBatchSize, conflictUpdateColumns } from "./sql.js";

export type PgDatabaseHandle = PostgresJsDatabase;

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
    fn: (tx: Parameters<Parameters<PgDatabaseHandle["transaction"]>[0]>[0]) => Promise<T>,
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

// --- PostgreSQL High-Level Query, Batch, Upsert & JSON Helpers ---

export async function pgCountRows<TTable extends PgTable>(
  db: PgDatabaseHandle,
  table: TTable,
  where?: SQL,
): Promise<number> {
  const base = db.select({ count: sql<number>`count(*)::int` }).from(table as PgTable);
  const rows = where ? await base.where(where) : await base;
  return Number(rows[0]?.count ?? 0);
}

export async function pgExistsRow<TTable extends PgTable>(
  db: PgDatabaseHandle,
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
  orderBy?: SQL | Column | readonly (SQL | Column)[];
  limit?: number;
  offset?: number;
}

export async function pgFindManyAndCount<TTable extends PgTable>(
  db: PgDatabaseHandle,
  options: PgFindManyOptions<TTable>,
): Promise<{ items: InferSelectModel<TTable>[]; total: number }> {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const query = db.select().from(options.table as PgTable);
  const filtered = options.where ? query.where(options.where) : query;
  const orderList = options.orderBy
    ? Array.isArray(options.orderBy)
      ? options.orderBy
      : [options.orderBy]
    : [];
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  const [rawItems, total] = await Promise.all([
    ordered.limit(limit).offset(offset),
    pgCountRows(db, options.table, options.where),
  ]);

  return { items: rawItems as unknown as InferSelectModel<TTable>[], total };
}

export interface PgBatchInsertOptions {
  chunkSize?: number;
  onConflictDoNothing?: boolean;
}

/**
 * Inserts rows in safely sized chunks (respecting PostgreSQL's 65,535 bind parameter limit).
 */
export async function pgBatchInsert<TTable extends PgTable>(
  db: PgDatabaseHandle,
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
  db: PgDatabaseHandle,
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

// --- Lightweight Typed PostgreSQL Repository Factory ---

export interface PgRepository<TTable extends PgTable, TId = string> {
  readonly db: PgDatabaseHandle;
  readonly table: TTable;
  findById(id: TId): Promise<InferSelectModel<TTable> | null>;
  findOne(where: SQL): Promise<InferSelectModel<TTable> | null>;
  findMany(options?: Omit<PgFindManyOptions<TTable>, "table">): Promise<InferSelectModel<TTable>[]>;
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: PgFindManyOptions<TTable>["orderBy"];
  }): Promise<OffsetPage<InferSelectModel<TTable>>>;
  count(where?: SQL): Promise<number>;
  exists(where: SQL): Promise<boolean>;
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
  ): Promise<InferSelectModel<TTable> | null>;
  deleteById(id: TId): Promise<boolean>;
}

export function createPgRepository<TTable extends PgTable, TIdColumn extends IndexColumn & Column>(
  db: PgDatabaseHandle,
  table: TTable,
  options: { idColumn: TIdColumn; idKey?: keyof TTable["_"]["columns"] },
): PgRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

  const idKey = (options.idKey ?? "id") as keyof TTable["_"]["columns"];

  return {
    db,
    table,
    async findById(id: TId): Promise<TSelect | null> {
      const rows = (await db
        .select()
        .from(table as PgTable)
        .where(eq(options.idColumn, id))
        .limit(1)) as TSelect[];
      return rows[0] ?? null;
    },
    async findOne(where: SQL): Promise<TSelect | null> {
      const rows = (await db
        .select()
        .from(table as PgTable)
        .where(where)
        .limit(1)) as TSelect[];
      return rows[0] ?? null;
    },
    async findMany(queryOpts = {}): Promise<TSelect[]> {
      const { items } = await pgFindManyAndCount(db, { table, ...queryOpts });
      return items;
    },
    async paginate(pageOpts): Promise<OffsetPage<TSelect>> {
      const page = Math.max(1, Math.floor(pageOpts.page));
      const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
      const { items, total } = await pgFindManyAndCount(db, {
        table,
        ...(pageOpts.where ? { where: pageOpts.where } : {}),
        ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      return buildOffsetPage(items, { page, pageSize, total });
    },
    count(where?: SQL) {
      return pgCountRows(db, table, where);
    },
    exists(where: SQL) {
      return pgExistsRow(db, table, where);
    },
    async insert(row: TInsert): Promise<TSelect> {
      const rows = (await db
        .insert(table)
        .values(row as never)
        .returning()) as unknown as TSelect[];
      return rows[0]!;
    },
    batchInsert(rows, batchOpts) {
      return pgBatchInsert(db, table, rows, batchOpts);
    },
    upsert(rows, upsertOpts = {}) {
      return pgUpsert(db, table, rows, {
        target: upsertOpts.target ?? options.idColumn,
        excludeFromUpdate: upsertOpts.excludeFromUpdate ?? [idKey],
        ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
      });
    },
    async updateById(id: TId, patch: Partial<TInsert>): Promise<TSelect | null> {
      const rows = (await db
        .update(table)
        .set(patch as never)
        .where(eq(options.idColumn, id))
        .returning()) as unknown as TSelect[];
      return rows[0] ?? null;
    },
    async deleteById(id: TId): Promise<boolean> {
      const rows = await db
        .delete(table)
        .where(eq(options.idColumn, id))
        .returning({ id: options.idColumn });
      return rows.length > 0;
    },
  };
}
