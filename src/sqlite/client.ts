import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type {
  DrizzleSQLiteConfig,
  IndexColumn,
  SQLiteColumn,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import type { SqliteTransactionClient, SyncResult } from "./queries.js";
import {
  createSqliteRepository,
  type SqliteRepository,
  type SqliteRepositoryOptions,
} from "./repository.js";
import { runSync } from "./sync.js";

export interface SqliteMigrateSyncOptions {
  /** Path to Drizzle Kit v1 migrations directory (`<timestamp>_<name>/migration.sql` subdirectories). */
  migrationsFolder: string;
  /** Custom migrations tracking table name (default: `"__drizzle_migrations"`). */
  migrationsTable?: string | undefined;
  /** Run `PRAGMA integrity_check;` after migrations complete (default: `false`). */
  verifyIntegrity?: boolean | undefined;
}

export interface SqliteMigrateOptions extends SqliteMigrateSyncOptions {
  /**
   * Automatically create a consistent single-file hot backup before applying migrations (file-backed DBs only).
   * Pass a custom destination path, or `true` to write `<dbPath>.pre-migrate-<timestamp>.bak`.
   */
  backupBeforeMigrate?: boolean | string | undefined;
}

export interface SqliteMigrateResult {
  ok: true;
  migrationsFolder: string;
  durationMs: number;
  backupPath?: string;
  integrityOk?: boolean;
}

export interface CreateSqliteClientOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Path to SQLite database file, or `:memory:` for ephemeral in-memory databases. */
  path: string;
  /** Enable WAL journal mode for file-backed DBs (default: true). */
  wal?: boolean | undefined;
  /** Enforce foreign key constraints (default: true). */
  foreignKeys?: boolean | undefined;
  /** Busy timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number | undefined;
  /** Synchronous pragma level (default: "NORMAL" when WAL is enabled). */
  synchronous?: "OFF" | "NORMAL" | "FULL" | "EXTRA" | undefined;
  /** Keep SQLite temporary tables and indices in memory (`PRAGMA temp_store = MEMORY;`, default: true). */
  tempStoreMemory?: boolean | undefined;
  /** Optional SQLite page cache budget in KiB (`PRAGMA cache_size = -<KiB>;`, e.g. `64000` for ~64MB). */
  cacheSizeKb?: number | undefined;
  /** POSIX mode for auto-created parent directories (default: 0o700). */
  dirMode?: number | undefined;
  /** Open read-only (default: false). */
  readOnly?: boolean | undefined;
  /** Optional Drizzle Kit migrations folder to apply automatically on startup (non-readOnly DBs). */
  migrationsFolder?: string | undefined;
  /** Optional Drizzle v1 `defineRelations(...)` object for typed `db.query.*` relational queries. */
  relations?: TRelations | undefined;
  /** Optional Drizzle query logger. */
  logger?: DrizzleSQLiteConfig<TRelations>["logger"] | undefined;
  /** Additional Drizzle SQLite config overrides (`jit`, `paramsInErrors`, `codecs`). */
  drizzleConfig?: Omit<DrizzleSQLiteConfig<TRelations>, "relations" | "logger"> | undefined;
}

export interface SqliteIntegrityResult {
  ok: boolean;
  result: string;
}

export interface SqliteClient<
  TRelations extends AnyRelations = EmptyRelations,
> extends SqliteTransactionClient {
  /** Strongly-typed Drizzle v1 `node-sqlite` database instance. */
  readonly db: NodeSQLiteDatabase<TRelations>;
  /** Direct escape hatch to Node / Bun built-in `DatabaseSync` (for FTS5, PRAGMAs, custom SQL). */
  readonly raw: DatabaseSync;
  readonly path: string;
  /** Creates a typed repository bound to this SQLite client. */
  repo<TTable extends SQLiteTable, TIdColumn extends IndexColumn & SQLiteColumn>(
    table: TTable,
    options: SqliteRepositoryOptions<TTable, TIdColumn>,
  ): SqliteRepository<TTable, TIdColumn["_"]["data"]>;
  /** Runs synchronous Drizzle Kit SQL migrations (accepts folder path string or `SqliteMigrateSyncOptions`). */
  migrate(folderOrOptions: string | SqliteMigrateSyncOptions): SqliteMigrateResult;
  /** Lightweight `SELECT 1` liveness probe returning latency in ms (mirrors `PgClient.healthCheck`). */
  healthCheck(): { ok: true; latencyMs: number };
  /** Online consistent hot backup producing a portable single-file SQLite snapshot. */
  backupTo(destinationPath: string): Promise<number>;
  /** Executes `PRAGMA integrity_check;`. */
  verifyIntegrity(): SqliteIntegrityResult;
  /** Closes the underlying `DatabaseSync` handle. */
  close(): void;
}

const VALID_SYNCHRONOUS_MODES = new Set(["OFF", "NORMAL", "FULL", "EXTRA"]);

/**
 * Async SQLite migration runner with optional pre-migration hot backup and post-migration integrity check.
 */
export async function runSqliteMigrations<TRelations extends AnyRelations = EmptyRelations>(
  client: SqliteClient<TRelations>,
  folderOrOptions: string | SqliteMigrateOptions,
): Promise<SqliteMigrateResult> {
  const opts: SqliteMigrateOptions =
    typeof folderOrOptions === "string" ? { migrationsFolder: folderOrOptions } : folderOrOptions;

  let backupPath: string | undefined;
  if (opts.backupBeforeMigrate && client.path !== ":memory:") {
    backupPath =
      typeof opts.backupBeforeMigrate === "string"
        ? opts.backupBeforeMigrate
        : `${client.path}.pre-migrate-${Date.now()}.bak`;
    await client.backupTo(backupPath);
  }

  const res = client.migrate({
    migrationsFolder: opts.migrationsFolder,
    ...(opts.migrationsTable !== undefined ? { migrationsTable: opts.migrationsTable } : {}),
    ...(opts.verifyIntegrity !== undefined ? { verifyIntegrity: opts.verifyIntegrity } : {}),
  });

  return {
    ...res,
    ...(backupPath !== undefined ? { backupPath } : {}),
  };
}

export function createSqliteClient<TRelations extends AnyRelations = EmptyRelations>(
  options: CreateSqliteClientOptions<TRelations>,
): SqliteClient<TRelations> {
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

  try {
    return initializeSqliteClient(raw, options, isMemory, readOnly);
  } catch (error) {
    raw.close();
    throw error;
  }
}

function initializeSqliteClient<TRelations extends AnyRelations>(
  raw: DatabaseSync,
  options: CreateSqliteClientOptions<TRelations>,
  isMemory: boolean,
  readOnly: boolean,
): SqliteClient<TRelations> {
  raw.exec(
    options.foreignKeys === false ? "PRAGMA foreign_keys = OFF;" : "PRAGMA foreign_keys = ON;",
  );
  if (!readOnly) {
    const useWal = !isMemory && (options.wal ?? true);
    if (useWal) raw.exec("PRAGMA journal_mode = WAL;");

    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (typeof busyTimeoutMs !== "number" || !Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`Invalid SQLite busyTimeoutMs: ${String(busyTimeoutMs)}`);
    }
    if (busyTimeoutMs > 0) raw.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)};`);

    const syncMode = options.synchronous ?? (useWal ? "NORMAL" : undefined);
    if (syncMode !== undefined) {
      if (!VALID_SYNCHRONOUS_MODES.has(syncMode)) {
        throw new Error(`Invalid SQLite synchronous PRAGMA mode: "${String(syncMode)}"`);
      }
      raw.exec(`PRAGMA synchronous = ${syncMode};`);
    }

    if (options.tempStoreMemory ?? true) raw.exec("PRAGMA temp_store = MEMORY;");

    if (options.cacheSizeKb !== undefined) {
      if (
        typeof options.cacheSizeKb !== "number" ||
        !Number.isFinite(options.cacheSizeKb) ||
        options.cacheSizeKb <= 0
      ) {
        throw new Error(`Invalid SQLite cacheSizeKb: ${String(options.cacheSizeKb)}`);
      }
      raw.exec(`PRAGMA cache_size = -${Math.floor(options.cacheSizeKb)};`);
    }
  }

  const db = drizzle({
    client: raw,
    ...options.drizzleConfig,
    ...(options.relations !== undefined ? { relations: options.relations } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  }) as NodeSQLiteDatabase<TRelations>;
  let txDepth = 0;

  const client: SqliteClient<TRelations> = {
    db,
    raw,
    path: options.path,
    repo(table, repoOptions) {
      return createSqliteRepository(client, table, repoOptions);
    },
    migrate(folderOrOptions: string | SqliteMigrateSyncOptions): SqliteMigrateResult {
      const opts: SqliteMigrateSyncOptions =
        typeof folderOrOptions === "string"
          ? { migrationsFolder: folderOrOptions }
          : folderOrOptions;
      const started = performance.now();
      migrate(db, {
        migrationsFolder: opts.migrationsFolder,
        ...(opts.migrationsTable !== undefined ? { migrationsTable: opts.migrationsTable } : {}),
      });
      let integrityOk: boolean | undefined;
      if (opts.verifyIntegrity) {
        const check = client.verifyIntegrity();
        integrityOk = check.ok;
        if (!check.ok) {
          throw new Error(`SQLite integrity check failed after migration: ${check.result}`);
        }
      }
      return {
        ok: true,
        migrationsFolder: opts.migrationsFolder,
        durationMs: Number((performance.now() - started).toFixed(2)),
        ...(integrityOk !== undefined ? { integrityOk } : {}),
      };
    },
    transaction<T>(fn: () => SyncResult<T>): T {
      const savepoint = txDepth > 0 ? `sp_${txDepth}` : undefined;
      raw.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      txDepth += 1;
      try {
        const result = runSync(fn);
        raw.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        // ON CONFLICT ROLLBACK may have already ended the entire transaction.
        if (raw.isTransaction === false) throw error;
        if (savepoint) {
          raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } else {
          raw.exec("ROLLBACK");
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },
    healthCheck() {
      const started = performance.now();
      raw.prepare("SELECT 1").get();
      return {
        ok: true as const,
        latencyMs: Number((performance.now() - started).toFixed(2)),
      };
    },
    async backupTo(destinationPath: string): Promise<number> {
      fs.mkdirSync(path.dirname(destinationPath), {
        recursive: true,
        mode: options.dirMode ?? 0o700,
      });
      const pages = await backup(raw, destinationPath);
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

  if (options.migrationsFolder) {
    if (readOnly) throw new Error("Cannot run migrationsFolder on a readOnly SQLite client");
    client.migrate(options.migrationsFolder);
  }

  return client;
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
