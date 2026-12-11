import type { AnyRelations } from "drizzle-orm";
import type { PgAsyncDatabase, PgAsyncTransaction, PgQueryResultHKT } from "drizzle-orm/pg-core";

/**
 * Driver-agnostic Drizzle v1 PostgreSQL database handle.
 * Works with `postgres.js`, `@electric-sql/pglite`, `node-postgres`, Neon, or Bun SQL.
 */
export type PgDatabaseHandle<TRelations extends AnyRelations = AnyRelations> = PgAsyncDatabase<
  PgQueryResultHKT,
  TRelations
>;

/**
 * Driver-agnostic Drizzle v1 PostgreSQL transaction handle.
 */
export type PgTransactionHandle<TRelations extends AnyRelations = AnyRelations> =
  PgAsyncTransaction<PgQueryResultHKT, TRelations>;

/**
 * Accepts either a root PostgreSQL database handle or an active transaction handle.
 */
export type PgExecutor<TRelations extends AnyRelations = AnyRelations> =
  | PgDatabaseHandle<TRelations>
  | PgTransactionHandle<TRelations>;
