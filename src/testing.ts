import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import type { PgDatabaseHandle } from "./pg.js";
import { createSqliteClient, type SqliteClient } from "./sqlite.js";

export interface TestPgOptions {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/pglite/migrator`. */
  migrationsFolder?: string;
}

export interface TestPgHandle {
  /** Typed as `PgDatabaseHandle` so production Postgres repositories accept it directly. */
  readonly db: PgDatabaseHandle;
  readonly pgliteDb: PgliteDatabase;
  readonly pglite: PGlite;
  exec(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Spins up a real in-process PostgreSQL engine via `@electric-sql/pglite` (zero Docker required).
 */
export async function createTestPg(options: TestPgOptions = {}): Promise<TestPgHandle> {
  const pglite = new PGlite();
  const pgliteDb = drizzlePglite({ client: pglite });

  if (options.ddl) {
    await pglite.exec(options.ddl);
  }
  if (options.migrationsFolder) {
    await migratePglite(pgliteDb, { migrationsFolder: options.migrationsFolder });
  }

  return {
    db: pgliteDb as unknown as PgDatabaseHandle,
    pgliteDb,
    pglite,
    async exec(sqlText: string) {
      await pglite.exec(sqlText);
    },
    async close() {
      await pglite.close();
    },
  };
}

export interface TestSqliteOptions {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/node-sqlite/migrator`. */
  migrationsFolder?: string;
}

/**
 * Creates an ephemeral `:memory:` Node 24 `node:sqlite` + Drizzle v1 client for fast unit tests.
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
