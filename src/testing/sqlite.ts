import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import type { DrizzleSQLiteConfig } from "drizzle-orm/sqlite-core";
import { createSqliteClient, type SqliteClient } from "../sqlite/client.js";

export interface TestSqliteOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string | undefined;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/node-sqlite/migrator`. */
  migrationsFolder?: string | undefined;
  /** Optional Drizzle v1 `defineRelations(...)` object for typed `db.query.*` relational queries. */
  relations?: TRelations | undefined;
  /** Optional Drizzle query logger. */
  logger?: DrizzleSQLiteConfig<TRelations>["logger"] | undefined;
}

/**
 * Creates an ephemeral `:memory:` built-in `node:sqlite` + Drizzle v1 client for fast unit tests.
 * Zero dependency on `@electric-sql/pglite` or PostgreSQL drivers.
 */
export function createTestSqlite<TRelations extends AnyRelations = EmptyRelations>(
  options: TestSqliteOptions<TRelations> = {},
): SqliteClient<TRelations> {
  const client = createSqliteClient<TRelations>({
    path: ":memory:",
    wal: false,
    ...(options.relations !== undefined ? { relations: options.relations } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  try {
    if (options.ddl) client.raw.exec(options.ddl);
    if (options.migrationsFolder) client.migrate(options.migrationsFolder);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
export { assertRowCount, defineFactory, defineSeeder } from "./factory.js";
