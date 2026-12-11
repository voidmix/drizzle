import { sql, type AnyRelations, type EmptyRelations } from "drizzle-orm";
import type { DrizzlePgConfig, IndexColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Options, type PostgresType, type Sql } from "postgres";
import { withDbRetry, type DbRetryOptions } from "../core/retry.js";
import { createPgRepository, type PgRepository, type PgRepositoryOptions } from "./repository.js";

export type PostgresJsTransactionHandle<TRelations extends AnyRelations = EmptyRelations> =
  Parameters<Parameters<PostgresJsDatabase<TRelations>["transaction"]>[0]>[0];

export interface CreatePgClientOptions<TRelations extends AnyRelations = EmptyRelations> {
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
  /** Optional Drizzle v1 `defineRelations(...)` object for typed `db.query.*` relational queries. */
  relations?: TRelations;
  /** Optional Drizzle query logger. */
  logger?: DrizzlePgConfig<TRelations>["logger"];
  /** Additional Drizzle PostgreSQL config overrides (`jit`, `paramsInErrors`, `codecs`). */
  drizzleConfig?: Omit<DrizzlePgConfig<TRelations>, "relations" | "logger">;
}

export interface PgClient<TRelations extends AnyRelations = EmptyRelations> {
  readonly db: PostgresJsDatabase<TRelations>;
  readonly sql: Sql;
  /** Creates a typed repository bound to this PostgreSQL client's Drizzle instance. */
  repo<TTable extends PgTable, TIdColumn extends IndexColumn & PgColumn>(
    table: TTable,
    options: PgRepositoryOptions<TTable, TIdColumn>,
  ): PgRepository<TTable, TIdColumn["_"]["data"]>;
  /** Executes controlled SQL migrations from a Drizzle Kit migrations folder. */
  migrate(migrationsFolder: string): Promise<void>;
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
