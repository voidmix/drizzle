import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Options, type PostgresType, type Sql } from "postgres";
import { withDbRetry, type DbRetryOptions } from "../core/retry.js";

export type PostgresJsTransactionHandle = Parameters<
  Parameters<PostgresJsDatabase["transaction"]>[0]
>[0];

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
  readonly db: PostgresJsDatabase;
  readonly sql: Sql;
  /** Executes controlled SQL migrations from a Drizzle Kit migrations folder. */
  migrate(migrationsFolder: string): Promise<void>;
  /** Lightweight `SELECT 1` liveness probe returning latency in ms. */
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;
  /** Executes a transaction with optional automatic retry on 40001/40P01 conflicts. */
  transaction<T>(
    fn: (tx: PostgresJsTransactionHandle) => Promise<T>,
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
