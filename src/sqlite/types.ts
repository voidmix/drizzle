import type { AnyRelations } from "drizzle-orm";
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core";

/**
 * Driver-agnostic synchronous Drizzle v1 SQLite database handle.
 * Works with `drizzle-orm/node-sqlite`, `drizzle-orm/bun-sqlite`, or any sync SQLite driver.
 */
export type SqliteDatabaseHandle = SQLiteAsyncDatabase<"sync", unknown, AnyRelations>;

/**
 * Minimal transaction-capable SQLite client contract consumed by query & repository helpers.
 */
export interface SqliteTransactionClient {
  readonly db: SqliteDatabaseHandle;
  transaction<T>(fn: () => T): T;
}
