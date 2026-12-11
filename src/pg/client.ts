import { sql, type AnyRelations, type EmptyRelations } from "drizzle-orm";
import type { DrizzlePgConfig, IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Options, type PostgresType, type Sql } from "postgres";
import { withDbRetry, type DbRetryOptions } from "../core/retry.js";
import type { PgDatabaseHandle } from "./queries.js";
import { createPgRepository, type PgRepository, type PgRepositoryOptions } from "./repository.js";

export type PostgresJsTransactionHandle<TRelations extends AnyRelations = EmptyRelations> =
  Parameters<Parameters<PostgresJsDatabase<TRelations>["transaction"]>[0]>[0];

export interface PgMigrateOptions {
  /** Path to Drizzle Kit v1 migrations directory (`<timestamp>_<name>/migration.sql` subdirectories). */
  migrationsFolder: string;
  /** Custom migrations tracking table name (default: `"__drizzle_migrations"`). */
  migrationsTable?: string | undefined;
  /** Custom migrations tracking schema name (default: `"drizzle"`). */
  migrationsSchema?: string | undefined;
  /**
   * Acquire a PostgreSQL session advisory lock before running migrations so concurrent multi-replica
   * startups serialize safely instead of racing (default: `true`; pass a string for a custom lock key).
   */
  advisoryLock?: boolean | string | undefined;
  /** Run a `SELECT 1` liveness probe after migrations complete (default: `false`). */
  verifyConnection?: boolean | undefined;
}

export interface PgMigrateResult {
  ok: true;
  migrationsFolder: string;
  durationMs: number;
  lockKey?: string;
}

export interface CreatePgClientOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Connection string (e.g. `process.env.DATABASE_URL`). */
  url: string;
  /** Max pooled connections (default: 10). */
  maxConnections?: number | undefined;
  /** Idle connection timeout in seconds (default: 20). */
  idleTimeoutSeconds?: number | undefined;
  /** Connect timeout in seconds (default: 10). */
  connectTimeoutSeconds?: number | undefined;
  /** Enable prepared statements (default: true; set false for PgBouncer transaction pooling). */
  prepare?: boolean | undefined;
  /** Additional raw postgres.js options. */
  postgresOptions?: Options<Record<string, PostgresType>> | undefined;
  /** Optional Drizzle v1 `defineRelations(...)` object for typed `db.query.*` relational queries. */
  relations?: TRelations | undefined;
  /** Optional Drizzle query logger. */
  logger?: DrizzlePgConfig<TRelations>["logger"] | undefined;
  /** Additional Drizzle PostgreSQL config overrides (`jit`, `paramsInErrors`, `codecs`). */
  drizzleConfig?: Omit<DrizzlePgConfig<TRelations>, "relations" | "logger"> | undefined;
}

export interface PgClient<TRelations extends AnyRelations = EmptyRelations> {
  readonly db: PostgresJsDatabase<TRelations>;
  readonly sql: Sql;
  /** Creates a typed repository bound to this PostgreSQL client's Drizzle instance. */
  repo<TTable extends PgTable, TIdColumn extends IndexColumn & PgColumn>(
    table: TTable,
    options: PgRepositoryOptions<TTable, TIdColumn>,
  ): PgRepository<TTable, TIdColumn["_"]["data"]>;
  /**
   * Executes Drizzle Kit SQL migrations from `migrationsFolder` (accepts folder path string or `PgMigrateOptions`).
   * Uses a PostgreSQL advisory lock by default so concurrent multi-instance boots serialize safely.
   */
  migrate(folderOrOptions: string | PgMigrateOptions): Promise<PgMigrateResult>;
  /** Lightweight `SELECT 1` liveness probe returning latency in ms. */
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;
  /** Executes a transaction with optional automatic retry on 40001/40P01 conflicts. */
  transaction<T>(
    fn: (tx: PostgresJsTransactionHandle<TRelations>) => Promise<T>,
    retryOptions?: DbRetryOptions,
  ): Promise<T>;
  /** Gracefully closes the underlying postgres.js pool. */
  close(timeoutSeconds?: number): Promise<void>;
}

const DEFAULT_PG_MIGRATE_LOCK_KEY = "voidmix:drizzle:migrate";

/**
 * Runs PostgreSQL Drizzle Kit SQL migrations with optional session advisory locking
 * (safe for both single-instance startups and multi-replica deployments).
 */
export async function runPgMigrations<TRelations extends AnyRelations = AnyRelations>(
  db: PgDatabaseHandle<TRelations> | PostgresJsDatabase<TRelations>,
  folderOrOptions: string | PgMigrateOptions,
  pool?: Sql,
): Promise<PgMigrateResult> {
  const opts: PgMigrateOptions =
    typeof folderOrOptions === "string" ? { migrationsFolder: folderOrOptions } : folderOrOptions;
  const lockOption = opts.advisoryLock ?? true;
  const lockKey =
    lockOption === false
      ? undefined
      : typeof lockOption === "string"
        ? lockOption
        : DEFAULT_PG_MIGRATE_LOCK_KEY;

  const started = performance.now();
  const migrateConfig = {
    migrationsFolder: opts.migrationsFolder,
    ...(opts.migrationsTable !== undefined ? { migrationsTable: opts.migrationsTable } : {}),
    ...(opts.migrationsSchema !== undefined ? { migrationsSchema: opts.migrationsSchema } : {}),
  };

  const targetDb = db as unknown as PostgresJsDatabase<TRelations>;
  const executeMigration = async () => {
    await migrate(targetDb, migrateConfig);
    if (opts.verifyConnection) {
      await targetDb.execute(sql`SELECT 1`);
    }
  };

  if (lockKey && pool) {
    const reserved = await pool.reserve();
    let lockAcquired = false;
    let hasError = false;
    let hasUnlockError = false;
    let unlockError: unknown;
    try {
      await reserved`SELECT pg_advisory_lock(hashtextextended(CAST(${lockKey} AS text), 0))`;
      lockAcquired = true;
      await executeMigration();
    } catch (error) {
      hasError = true;
      throw error;
    } finally {
      try {
        if (lockAcquired) {
          await reserved`SELECT pg_advisory_unlock(hashtextextended(CAST(${lockKey} AS text), 0))`;
        }
      } catch (err) {
        hasUnlockError = true;
        unlockError = err;
      } finally {
        reserved.release();
      }
    }
    if (!hasError && hasUnlockError) throw unlockError;
  } else {
    await executeMigration();
  }

  return {
    ok: true,
    migrationsFolder: opts.migrationsFolder,
    durationMs: Number((performance.now() - started).toFixed(2)),
    ...(lockKey && pool ? { lockKey } : {}),
  };
}

export function createPgClient<TRelations extends AnyRelations = EmptyRelations>(
  options: CreatePgClientOptions<TRelations>,
): PgClient<TRelations> {
  const client = postgres(options.url, {
    max: options.maxConnections ?? 10,
    idle_timeout: options.idleTimeoutSeconds ?? 20,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    prepare: options.prepare ?? true,
    ...options.postgresOptions,
  });

  const db = drizzle({
    client,
    ...options.drizzleConfig,
    ...(options.relations !== undefined ? { relations: options.relations } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  }) as PostgresJsDatabase<TRelations>;

  return {
    db,
    sql: client,
    repo(table, repoOptions) {
      return createPgRepository(db, table, repoOptions);
    },
    migrate(folderOrOptions: string | PgMigrateOptions) {
      return runPgMigrations(db, folderOrOptions, client);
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
