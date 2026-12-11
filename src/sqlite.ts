import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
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
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type { IndexColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { buildOffsetPage, clampLimit, type OffsetPage } from "./pagination.js";
import { chunkArray, computeSafeBatchSize, conflictUpdateColumns } from "./sql.js";

export type SqliteDatabaseHandle = NodeSQLiteDatabase;

const SQLITE_SAFE_BIND_PARAMS = 900;

export interface CreateSqliteClientOptions {
  /** Path to SQLite database file, or `:memory:` for ephemeral in-memory databases. */
  path: string;
  /** Enable WAL journal mode for file-backed DBs (default: true). */
  wal?: boolean;
  /** Enforce foreign key constraints (default: true). */
  foreignKeys?: boolean;
  /** Busy timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
  /** Synchronous pragma level (default: "NORMAL" when WAL is enabled). */
  synchronous?: "OFF" | "NORMAL" | "FULL" | "EXTRA";
  /** POSIX mode for auto-created parent directories (default: 0o700). */
  dirMode?: number;
  /** Open read-only (default: false). */
  readOnly?: boolean;
}

export interface SqliteIntegrityResult {
  ok: boolean;
  result: string;
}

export interface SqliteClient {
  /** Strongly-typed Drizzle v1 `node-sqlite` database instance. */
  readonly db: SqliteDatabaseHandle;
  /** Direct escape hatch to Node 24's built-in `DatabaseSync` (for FTS5, PRAGMAs, custom SQL). */
  readonly raw: DatabaseSync;
  readonly path: string;
  /** Runs synchronous Drizzle Kit SQL migrations from the given folder. */
  migrate(migrationsFolder: string): void;
  /** Executes a synchronous SQLite transaction (supports nested savepoints via rollback on throw). */
  transaction<T>(fn: () => T): T;
  /** Online consistent hot backup via Node 24 built-in `node:sqlite` `backup()`. */
  backupTo(destinationPath: string): Promise<number>;
  /** Executes `PRAGMA integrity_check;`. */
  verifyIntegrity(): SqliteIntegrityResult;
  /** Closes the underlying `DatabaseSync` handle. */
  close(): void;
}

export function createSqliteClient(options: CreateSqliteClientOptions): SqliteClient {
  const isMemory = options.path === ":memory:";
  const readOnly = options.readOnly ?? false;

  if (!isMemory && !readOnly) {
    fs.mkdirSync(path.dirname(options.path), {
      recursive: true,
      mode: options.dirMode ?? 0o700,
    });
  }

  const raw = readOnly
    ? new DatabaseSync(options.path, { readOnly: true })
    : new DatabaseSync(options.path);

  if (!readOnly) {
    const useWal = !isMemory && (options.wal ?? true);
    if (useWal) {
      raw.exec("PRAGMA journal_mode = WAL;");
    }
    if (options.foreignKeys ?? true) {
      raw.exec("PRAGMA foreign_keys = ON;");
    }
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (busyTimeoutMs > 0) {
      raw.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)};`);
    }
    const syncMode = options.synchronous ?? (useWal ? "NORMAL" : undefined);
    if (syncMode) {
      raw.exec(`PRAGMA synchronous = ${syncMode};`);
    }
  }

  const db = drizzle({ client: raw });
  let txDepth = 0;

  return {
    db,
    raw,
    path: options.path,
    migrate(migrationsFolder: string) {
      migrate(db, { migrationsFolder });
    },
    transaction<T>(fn: () => T): T {
      if (txDepth > 0) {
        const savepoint = `sp_${txDepth}`;
        txDepth += 1;
        raw.exec(`SAVEPOINT ${savepoint}`);
        try {
          const result = fn();
          raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
          throw error;
        } finally {
          txDepth -= 1;
        }
      }

      txDepth = 1;
      raw.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        raw.exec("COMMIT");
        return result;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      } finally {
        txDepth = 0;
      }
    },
    async backupTo(destinationPath: string): Promise<number> {
      fs.mkdirSync(path.dirname(destinationPath), {
        recursive: true,
        mode: options.dirMode ?? 0o700,
      });
      const pages = await backup(raw, destinationPath);
      // Normalize destination journal mode to DELETE so the backup is a portable
      // single-file SQLite snapshot readable in readOnly mode on both Node and Bun.
      const dest = new DatabaseSync(destinationPath);
      try {
        dest.exec("PRAGMA journal_mode = DELETE;");
      } finally {
        dest.close();
      }
      return pages;
    },
    verifyIntegrity(): SqliteIntegrityResult {
      const row = raw.prepare("PRAGMA integrity_check;").get() as
        | { integrity_check: string }
        | undefined;
      const result = row?.integrity_check ?? "unknown";
      return { ok: result === "ok", result };
    },
    close() {
      raw.close();
    },
  };
}

/**
 * Safely quotes user search terms for SQLite FTS5 `MATCH` queries so punctuation
 * (hyphens, colons, quotes, operators) never triggers FTS5 syntax errors.
 */
export function formatFtsMatchQuery(input: string, options?: { prefix?: boolean }): string {
  const terms = input
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((term) => {
      const escaped = `"${term.replaceAll('"', '""')}"`;
      return options?.prefix ? `${escaped}*` : escaped;
    });
  return terms.join(" ");
}

// --- SQLite High-Level Synchronous Query, Batch, Upsert & JSON Helpers ---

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
  orderBy?: SQL | Column | readonly (SQL | Column)[];
  limit?: number;
  offset?: number;
}

export function sqliteFindManyAndCount<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  options: SqliteFindManyOptions<TTable>,
): { items: InferSelectModel<TTable>[]; total: number } {
  const limit = clampLimit(options.limit, { defaultLimit: 50, maxLimit: 500 });
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const query = db.select().from(options.table as SQLiteTable);
  const filtered = options.where ? query.where(options.where) : query;
  const orderList = options.orderBy
    ? Array.isArray(options.orderBy)
      ? options.orderBy
      : [options.orderBy]
    : [];
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  const items = ordered.limit(limit).offset(offset).all() as InferSelectModel<TTable>[];
  const total = sqliteCountRows(db, options.table, options.where);
  return { items, total };
}

export interface SqliteBatchInsertOptions {
  chunkSize?: number;
  onConflictDoNothing?: boolean;
}

/**
 * Inserts rows in safely sized chunks inside a single synchronous SQLite transaction.
 */
export function sqliteBatchInsert<TTable extends SQLiteTable>(
  client: SqliteClient,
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

  client.transaction(() => {
    for (const chunk of chunks) {
      const insert = client.db.insert(table).values(chunk as never);
      if (options.onConflictDoNothing) {
        insert.onConflictDoNothing().run();
      } else {
        insert.run();
      }
    }
  });

  return { insertedChunks: chunks.length, totalRows: rows.length };
}

export interface SqliteUpsertOptions<TTable extends SQLiteTable> {
  target: IndexColumn | IndexColumn[];
  excludeFromUpdate?: readonly (keyof TTable["_"]["columns"])[];
  chunkSize?: number;
}

/**
 * Performs single or bulk SQLite upsert (`ON CONFLICT DO UPDATE`) inside a synchronous transaction.
 */
export function sqliteUpsert<TTable extends SQLiteTable>(
  client: SqliteClient,
  table: TTable,
  rows: readonly InferInsertModel<TTable>[],
  options: SqliteUpsertOptions<TTable>,
): InferSelectModel<TTable>[] {
  if (rows.length === 0) return [];
  const colCount = Object.keys(getTableColumns(table)).length;
  const chunkSize = options.chunkSize ?? computeSafeBatchSize(colCount, SQLITE_SAFE_BIND_PARAMS);
  const chunks = chunkArray(rows, chunkSize);
  const setColumns = conflictUpdateColumns(table, options.excludeFromUpdate ?? []);
  const hasUpdateColumns = Object.keys(setColumns).length > 0;

  const returned: InferSelectModel<TTable>[] = [];
  client.transaction(() => {
    for (const chunk of chunks) {
      const baseInsert = client.db.insert(table).values(chunk as never);
      const batch = (hasUpdateColumns
        ? baseInsert.onConflictDoUpdate({
            target: options.target,
            set: setColumns as never,
          })
        : baseInsert.onConflictDoNothing({ target: options.target })
      )
        .returning()
        .all() as unknown as InferSelectModel<TTable>[];
      returned.push(...batch);
    }
  });

  return returned;
}

/**
 * Builds a typed SQLite `json_object(...)` SQL expression.
 */
export function sqliteJsonObject<TShape extends Record<string, SQLWrapper>>(
  shape: TShape,
): SQL<string> {
  const entries = Object.entries(shape);
  if (entries.length === 0) {
    return sql<string>`'{}'`;
  }
  const args: SQL[] = [];
  for (const [key, expr] of entries) {
    const escapedKey = key.replaceAll("'", "''");
    args.push(sql.raw(`'${escapedKey}'`), sql`${expr}`);
  }
  return sql<string>`json_object(${sql.join(args, sql`, `)})`;
}

/**
 * Builds a typed SQLite `coalesce(json_group_array(expr), '[]')` SQL expression.
 */
export function sqliteJsonAgg(expr: SQLWrapper): SQL<string> {
  return sql<string>`coalesce(json_group_array(${expr}), '[]')`;
}

// --- Lightweight Typed SQLite Repository Factory ---

export interface SqliteRepository<TTable extends SQLiteTable, TId = string> {
  readonly client: SqliteClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  findById(id: TId): InferSelectModel<TTable> | null;
  findOne(where: SQL): InferSelectModel<TTable> | null;
  findMany(options?: Omit<SqliteFindManyOptions<TTable>, "table">): InferSelectModel<TTable>[];
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: SqliteFindManyOptions<TTable>["orderBy"];
  }): OffsetPage<InferSelectModel<TTable>>;
  count(where?: SQL): number;
  exists(where: SQL): boolean;
  insert(row: InferInsertModel<TTable>): InferSelectModel<TTable>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: SqliteBatchInsertOptions,
  ): { insertedChunks: number; totalRows: number };
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<SqliteUpsertOptions<TTable>>,
  ): InferSelectModel<TTable>[];
  updateById(id: TId, patch: Partial<InferInsertModel<TTable>>): InferSelectModel<TTable> | null;
  deleteById(id: TId): boolean;
}

export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & Column,
>(
  client: SqliteClient,
  table: TTable,
  options: { idColumn: TIdColumn; idKey?: keyof TTable["_"]["columns"] },
): SqliteRepository<TTable, TIdColumn["_"]["data"]> {
  type TId = TIdColumn["_"]["data"];
  type TSelect = InferSelectModel<TTable>;
  type TInsert = InferInsertModel<TTable>;

  const idKey = (options.idKey ?? "id") as keyof TTable["_"]["columns"];

  return {
    client,
    db: client.db,
    table,
    findById(id: TId): TSelect | null {
      const rows = client.db
        .select()
        .from(table as SQLiteTable)
        .where(eq(options.idColumn, id))
        .limit(1)
        .all() as TSelect[];
      return rows[0] ?? null;
    },
    findOne(where: SQL): TSelect | null {
      const rows = client.db
        .select()
        .from(table as SQLiteTable)
        .where(where)
        .limit(1)
        .all() as TSelect[];
      return rows[0] ?? null;
    },
    findMany(queryOpts = {}): TSelect[] {
      return sqliteFindManyAndCount(client.db, { table, ...queryOpts }).items;
    },
    paginate(pageOpts): OffsetPage<TSelect> {
      const page = Math.max(1, Math.floor(pageOpts.page));
      const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
      const { items, total } = sqliteFindManyAndCount(client.db, {
        table,
        ...(pageOpts.where ? { where: pageOpts.where } : {}),
        ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      return buildOffsetPage(items, { page, pageSize, total });
    },
    count(where?: SQL): number {
      return sqliteCountRows(client.db, table, where);
    },
    exists(where: SQL): boolean {
      return sqliteExistsRow(client.db, table, where);
    },
    insert(row: TInsert): TSelect {
      const rows = client.db
        .insert(table)
        .values(row as never)
        .returning()
        .all() as unknown as TSelect[];
      return rows[0]!;
    },
    batchInsert(rows, batchOpts) {
      return sqliteBatchInsert(client, table, rows, batchOpts);
    },
    upsert(rows, upsertOpts = {}) {
      return sqliteUpsert(client, table, rows, {
        target: upsertOpts.target ?? options.idColumn,
        excludeFromUpdate: upsertOpts.excludeFromUpdate ?? [idKey],
        ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
      });
    },
    updateById(id: TId, patch: Partial<TInsert>): TSelect | null {
      const rows = client.db
        .update(table)
        .set(patch as never)
        .where(eq(options.idColumn, id))
        .returning()
        .all() as unknown as TSelect[];
      return rows[0] ?? null;
    },
    deleteById(id: TId): boolean {
      const rows = client.db
        .delete(table)
        .where(eq(options.idColumn, id))
        .returning({ id: options.idColumn })
        .all();
      return rows.length > 0;
    },
  };
}
