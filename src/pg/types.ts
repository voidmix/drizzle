import type { AnyRelations } from "drizzle-orm";
import type { PgAsyncDatabase, PgAsyncTransaction, PgQueryResultHKT } from "drizzle-orm/pg-core";

/**
 * Driver-agnostic Drizzle v1 PostgreSQL database handle.
 * Works with `postgres.js`, `@electric-sql/pglite`, `node-postgres`, Neon, or Bun SQL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgDatabaseHandle = PgAsyncDatabase<PgQueryResultHKT, AnyRelations>;

/**
 * Driver-agnostic Drizzle v1 PostgreSQL transaction handle.
 */
export type PgTransactionHandle = PgAsyncTransaction<PgQueryResultHKT, AnyRelations>;

/**
 * Accepts either a root PostgreSQL database handle or an active transaction handle.
 */
export type PgExecutor = PgDatabaseHandle | PgTransactionHandle;
