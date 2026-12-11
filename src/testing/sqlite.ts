import { createSqliteClient, type SqliteClient } from "../sqlite/client.js";

export interface TestSqliteOptions {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/node-sqlite/migrator`. */
  migrationsFolder?: string;
}

/**
 * Creates an ephemeral `:memory:` built-in `node:sqlite` + Drizzle v1 client for fast unit tests.
 * Zero dependency on `@electric-sql/pglite` or PostgreSQL drivers.
 */
export function createTestSqlite(options: TestSqliteOptions = {}): SqliteClient {
  const client = createSqliteClient({ path: ":memory:", wal: false });
  if (options.ddl) {
    client.raw.exec(options.ddl);
  }
  if (options.migrationsFolder) {
    client.migrate(options.migrationsFolder);
  }
  return client;
}
