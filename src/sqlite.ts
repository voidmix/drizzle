import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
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
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type { IndexColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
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

// --- SQLite Dialect SQL Expressions ---

/**
 * Builds a typed SQLite `CAST(expr AS <sqliteType>)` SQL expression.
 */
export function sqliteCast<T = unknown>(expr: SQLWrapper, sqliteType: string): SQL<T> {
  const safeType = assertSafeSqlType(sqliteType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}

/**
 * Builds a typed SQLite string concatenation expression using `||`.
 */
export function sqliteConcat(...exprs: readonly (SQLWrapper | string)[]): SQL<string> {
  if (exprs.length === 0) return sql<string>`''`;
  const parts = exprs.map((e) => sql`${e}`);
  return sql<string>`(${sql.join(parts, sql` || `)})`;
}

/**
 * Builds a typed SQLite `INSTR(str, substr)` SQL expression (1-based index, 0 if not found).
 */
export function sqliteInstr(str: SQLWrapper, substr: SQLWrapper | string): SQL<number> {
  return sql<number>`INSTR(${str}, ${substr})`.mapWith(Number);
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

// --- SQLite High-Level Synchronous Query, Cursor, Batch, Upsert, Update & Delete Helpers ---

function normalizeOrderBy(orderBy?: SQL | Column | readonly (SQL | Column)[]): (SQL | Column)[] {
  if (!orderBy) return [];
  return Array.isArray(orderBy) ? [...orderBy] : [orderBy as SQL | Column];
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
  const orderList = normalizeOrderBy(options.orderBy);
  const ordered = orderList.length > 0 ? filtered.orderBy(...orderList) : filtered;

  const items = ordered.limit(limit).offset(offset).all() as unknown as InferSelectModel<TTable>[];
  const total = sqliteCountRows(db, options.table, options.where);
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

export interface SqliteUpdateManyBaseOptions<TTable extends SQLiteTable> {
  where: SQL;
  set: Partial<InferInsertModel<TTable>> | Record<string, unknown>;
  /** Optional row cap; requires `idColumn` when specified. */
  limit?: number;
  orderBy?: SQL | Column | readonly (SQL | Column)[];
  idColumn?: Column;
}

export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning: true },
): InferSelectModel<TTable>[];
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: false },
): number;
export function sqliteUpdateMany<TTable extends SQLiteTable>(
  client: SqliteClient,
  table: TTable,
  options: SqliteUpdateManyBaseOptions<TTable> & { returning?: boolean },
): number | InferSelectModel<TTable>[] {
  return client.transaction(() => {
    let effectiveWhere: SQL = options.where;

    if (options.limit !== undefined) {
      if (!options.idColumn) {
        throw new Error("sqliteUpdateMany requires `idColumn` when `limit` is specified.");
      }
      const cap = Math.max(0, Math.floor(options.limit));
      if (cap === 0) {
        return options.returning ? [] : 0;
      }
      const orderList = normalizeOrderBy(options.orderBy);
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
      effectiveWhere = inArray(options.idColumn, ids as never[]);
    }

    if (options.returning) {
      return client.db
        .update(table)
        .set(options.set as never)
        .where(effectiveWhere)
        .returning()
        .all() as unknown as InferSelectModel<TTable>[];
    }

    const rows = client.db
      .update(table)
      .set(options.set as never)
      .where(effectiveWhere)
      .returning({ _updated: sql<number>`1` })
      .all();
    return rows.length;
  });
}

export function sqliteDeleteByIds<TTable extends SQLiteTable, TId>(
  client: SqliteClient,
  table: TTable,
  idColumn: Column,
  ids: readonly TId[],
  options: { where?: SQL; chunkSize?: number } = {},
): number {
  if (ids.length === 0) return 0;
  const uniqueIds = [...new Set(ids)];
  const chunkSize = options.chunkSize ?? SQLITE_SAFE_BIND_PARAMS;
  const chunks = chunkArray(uniqueIds, chunkSize);

  let deleted = 0;
  client.transaction(() => {
    for (const chunk of chunks) {
      const condition = whereAll(inArray(idColumn, chunk as never[]), options.where);
      const rows = client.db
        .delete(table)
        .where(condition)
        .returning({ _deleted: sql<number>`1` })
        .all();
      deleted += rows.length;
    }
  });
  return deleted;
}

export function sqliteDeleteWhere<TTable extends SQLiteTable>(
  db: SqliteDatabaseHandle,
  table: TTable,
  where: SQL,
): number {
  const rows = db
    .delete(table)
    .where(where)
    .returning({ _deleted: sql<number>`1` })
    .all();
  return rows.length;
}

// --- Lightweight Typed SQLite Repository Factory ---

export interface SqliteReadOptions {
  /** Include soft-deleted rows when `deletedAtColumn` is configured (default: false). */
  includeDeleted?: boolean;
}

export interface SqliteRepositoryOptions<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & Column,
> {
  idColumn: TIdColumn;
  idKey?: keyof TTable["_"]["columns"];
  /** Optional `updated_at` column automatically stamped on update & upsert when omitted. */
  updatedAtColumn?: Column;
  /** Optional `deleted_at` column enabling opt-in soft deletes and automatic `IS NULL` filtering. */
  deletedAtColumn?: Column;
  /** Clock provider for `updatedAtColumn` / `deletedAtColumn` (default: `() => new Date().toISOString()`). */
  now?: () => Date | string | number;
}

export interface SqliteRepository<TTable extends SQLiteTable, TId = string> {
  readonly client: SqliteClient;
  readonly db: SqliteDatabaseHandle;
  readonly table: TTable;
  /** Runs `fn` inside a synchronous SQLite transaction (supports nested savepoints). */
  inTransaction<T>(fn: (repo: this) => T): T;
  /** Extends the repository with custom domain methods. */
  extend<TExtra extends Record<string, unknown>>(
    factory: (base: SqliteRepository<TTable, TId>) => TExtra,
  ): SqliteRepository<TTable, TId> & TExtra;
  findById(id: TId, options?: SqliteReadOptions): InferSelectModel<TTable> | null;
  findByIdOrThrow(
    id: TId,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  findByIds(
    ids: readonly TId[],
    options?: SqliteReadOptions & { chunkSize?: number },
  ): InferSelectModel<TTable>[];
  findOne(where: SQL, options?: SqliteReadOptions): InferSelectModel<TTable> | null;
  findOneOrThrow(
    where: SQL,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  findMany(
    options?: Omit<SqliteFindManyOptions<TTable>, "table"> & SqliteReadOptions,
  ): InferSelectModel<TTable>[];
  paginate(options: {
    page: number;
    pageSize: number;
    where?: SQL;
    orderBy?: SqliteFindManyOptions<TTable>["orderBy"];
    includeDeleted?: boolean;
  }): OffsetPage<InferSelectModel<TTable>>;
  cursorPaginate(options: {
    orderBy: readonly KeysetColumnSpec[];
    cursor?: string | null;
    limit?: number;
    where?: SQL;
    includeDeleted?: boolean;
  }): CursorPage<InferSelectModel<TTable>>;
  count(where?: SQL, options?: SqliteReadOptions): number;
  exists(where: SQL, options?: SqliteReadOptions): boolean;
  insert(row: InferInsertModel<TTable>): InferSelectModel<TTable>;
  batchInsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: SqliteBatchInsertOptions,
  ): { insertedChunks: number; totalRows: number };
  upsert(
    rows: readonly InferInsertModel<TTable>[],
    options?: Partial<SqliteUpsertOptions<TTable>>,
  ): InferSelectModel<TTable>[];
  updateById(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: SqliteReadOptions,
  ): InferSelectModel<TTable> | null;
  updateByIdOrThrow(
    id: TId,
    patch: Partial<InferInsertModel<TTable>>,
    options?: SqliteReadOptions & { message?: string },
  ): InferSelectModel<TTable>;
  updateMany(
    options: Omit<SqliteUpdateManyBaseOptions<TTable>, "idColumn"> &
      SqliteReadOptions & { returning: true },
  ): InferSelectModel<TTable>[];
  updateMany(
    options: Omit<SqliteUpdateManyBaseOptions<TTable>, "idColumn"> &
      SqliteReadOptions & { returning?: false },
  ): number;
  deleteById(id: TId): boolean;
  deleteByIds(ids: readonly TId[], options?: { chunkSize?: number }): number;
  deleteWhere(where: SQL): number;
  softDeleteById(id: TId): InferSelectModel<TTable> | null;
  restoreById(id: TId): InferSelectModel<TTable> | null;
}

export function createSqliteRepository<
  TTable extends SQLiteTable,
  TIdColumn extends IndexColumn & Column,
>(
  client: SqliteClient,
  table: TTable,
  options: SqliteRepositoryOptions<TTable, TIdColumn>,
): SqliteRepository<TTable, TIdColumn["_"]["data"]> {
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
  const getNow = options.now ?? (() => new Date().toISOString());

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
    extensions: ReadonlyArray<(base: SqliteRepository<TTable, TId>) => Record<string, unknown>>,
  ): SqliteRepository<TTable, TId> & TExtra {
    const base: SqliteRepository<TTable, TId> = {
      client,
      db: client.db,
      table,
      inTransaction<T>(fn: (repo: typeof this) => T): T {
        return client.transaction(() => fn(this));
      },
      extend<TNext extends Record<string, unknown>>(
        factory: (current: SqliteRepository<TTable, TId>) => TNext,
      ) {
        return buildRepo<TExtra & TNext>([...extensions, factory]);
      },
      findById(id: TId, readOpts?: SqliteReadOptions): TSelect | null {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = client.db
          .select()
          .from(table as SQLiteTable)
          .where(condition)
          .limit(1)
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      findByIdOrThrow(id: TId, readOpts?: SqliteReadOptions & { message?: string }): TSelect {
        const found = base.findById(id, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return found;
      },
      findByIds(ids: readonly TId[], readOpts?: SqliteReadOptions & { chunkSize?: number }) {
        const softFilter = applySoftDeleteFilter(undefined, readOpts?.includeDeleted);
        return sqliteFindByIds(client.db, table, options.idColumn, ids, {
          ...(softFilter ? { where: softFilter } : {}),
          ...(readOpts?.chunkSize !== undefined ? { chunkSize: readOpts.chunkSize } : {}),
        });
      },
      findOne(where: SQL, readOpts?: SqliteReadOptions): TSelect | null {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted);
        const rows = client.db
          .select()
          .from(table as SQLiteTable)
          .where(condition)
          .limit(1)
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      findOneOrThrow(where: SQL, readOpts?: SqliteReadOptions & { message?: string }): TSelect {
        const found = base.findOne(where, readOpts);
        if (!found) {
          throw new DbNotFoundError(readOpts?.message ?? "Record not found");
        }
        return found;
      },
      findMany(queryOpts = {}): TSelect[] {
        const { includeDeleted, where, ...rest } = queryOpts;
        const effectiveWhere = applySoftDeleteFilter(where, includeDeleted);
        return sqliteFindManyAndCount(client.db, {
          table,
          ...rest,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        }).items;
      },
      paginate(pageOpts): OffsetPage<TSelect> {
        const page = Math.max(1, Math.floor(pageOpts.page));
        const pageSize = clampLimit(pageOpts.pageSize, { defaultLimit: 25, maxLimit: 200 });
        const effectiveWhere = applySoftDeleteFilter(pageOpts.where, pageOpts.includeDeleted);
        const { items, total } = sqliteFindManyAndCount(client.db, {
          table,
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
          ...(pageOpts.orderBy ? { orderBy: pageOpts.orderBy } : {}),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        });
        return buildOffsetPage(items, { page, pageSize, total });
      },
      cursorPaginate(cursorOpts): CursorPage<TSelect> {
        const effectiveWhere = applySoftDeleteFilter(cursorOpts.where, cursorOpts.includeDeleted);
        return sqliteCursorPaginate(client.db, {
          table,
          orderBy: cursorOpts.orderBy,
          ...(cursorOpts.cursor !== undefined ? { cursor: cursorOpts.cursor } : {}),
          ...(cursorOpts.limit !== undefined ? { limit: cursorOpts.limit } : {}),
          ...(effectiveWhere ? { where: effectiveWhere } : {}),
        });
      },
      count(where?: SQL, readOpts?: SqliteReadOptions): number {
        return sqliteCountRows(
          client.db,
          table,
          applySoftDeleteFilter(where, readOpts?.includeDeleted),
        );
      },
      exists(where: SQL, readOpts?: SqliteReadOptions): boolean {
        const condition = applySoftDeleteFilter(where, readOpts?.includeDeleted)!;
        return sqliteExistsRow(client.db, table, condition);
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
        const stampedRows = updatedAtKey
          ? rows.map((row) => stampUpdatedAt(row as Record<string, unknown>) as TInsert)
          : rows;
        return sqliteUpsert(client, table, stampedRows, {
          target: upsertOpts.target ?? options.idColumn,
          excludeFromUpdate: upsertOpts.excludeFromUpdate ?? [idKey],
          ...(upsertOpts.chunkSize !== undefined ? { chunkSize: upsertOpts.chunkSize } : {}),
        });
      },
      updateById(id: TId, patch: Partial<TInsert>, readOpts?: SqliteReadOptions): TSelect | null {
        const condition = applySoftDeleteFilter(eq(options.idColumn, id), readOpts?.includeDeleted);
        const rows = client.db
          .update(table)
          .set(stampUpdatedAt(patch as Record<string, unknown>) as never)
          .where(condition)
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      updateByIdOrThrow(
        id: TId,
        patch: Partial<TInsert>,
        readOpts?: SqliteReadOptions & { message?: string },
      ): TSelect {
        const updated = base.updateById(id, patch, readOpts);
        if (!updated) {
          throw new DbNotFoundError(readOpts?.message ?? `Record not found for id "${String(id)}"`);
        }
        return updated;
      },
      updateMany(updateOpts: {
        where: SQL;
        set: Partial<TInsert> | Record<string, unknown>;
        limit?: number;
        orderBy?: SQL | Column | readonly (SQL | Column)[];
        includeDeleted?: boolean;
        returning?: boolean;
      }): never {
        const effectiveWhere = applySoftDeleteFilter(updateOpts.where, updateOpts.includeDeleted)!;
        const stampedSet = stampUpdatedAt(updateOpts.set as Record<string, unknown>);
        return sqliteUpdateMany(client, table, {
          where: effectiveWhere,
          set: stampedSet,
          idColumn: options.idColumn,
          ...(updateOpts.limit !== undefined ? { limit: updateOpts.limit } : {}),
          ...(updateOpts.orderBy ? { orderBy: updateOpts.orderBy } : {}),
          ...(updateOpts.returning ? { returning: true as const } : { returning: false as const }),
        } as never) as never;
      },
      deleteById(id: TId): boolean {
        const rows = client.db
          .delete(table)
          .where(eq(options.idColumn, id))
          .returning({ id: options.idColumn })
          .all();
        return rows.length > 0;
      },
      deleteByIds(ids: readonly TId[], delOpts?: { chunkSize?: number }): number {
        return sqliteDeleteByIds(client, table, options.idColumn, ids, delOpts);
      },
      deleteWhere(where: SQL): number {
        return sqliteDeleteWhere(client.db, table, where);
      },
      softDeleteById(id: TId): TSelect | null {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "softDeleteById requires `deletedAtColumn` to be configured on createSqliteRepository.",
          );
        }
        const nowVal = getNow();
        const patch: Record<string, unknown> = { [deletedAtKey]: nowVal };
        if (updatedAtKey) patch[updatedAtKey as string] = nowVal;
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNull(options.deletedAtColumn)))
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
      restoreById(id: TId): TSelect | null {
        if (!options.deletedAtColumn || !deletedAtKey) {
          throw new Error(
            "restoreById requires `deletedAtColumn` to be configured on createSqliteRepository.",
          );
        }
        const patch: Record<string, unknown> = { [deletedAtKey]: null };
        if (updatedAtKey) patch[updatedAtKey as string] = getNow();
        const rows = client.db
          .update(table)
          .set(patch as never)
          .where(whereAll(eq(options.idColumn, id), isNotNull(options.deletedAtColumn)))
          .returning()
          .all() as unknown as TSelect[];
        return rows[0] ?? null;
      },
    };

    let combined = base as SqliteRepository<TTable, TId> & Record<string, unknown>;
    for (const ext of extensions) {
      const extra = ext(combined);
      combined = Object.assign(combined, extra);
    }
    return combined as SqliteRepository<TTable, TId> & TExtra;
  }

  return buildRepo([]);
}
