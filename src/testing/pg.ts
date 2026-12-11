import type { PGlite } from "@electric-sql/pglite";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PgDatabaseHandle } from "../pg/types.js";

export interface TestPgOptions {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/pglite/migrator`. */
  migrationsFolder?: string;
}

export interface TestPgHandle {
  /** Driver-agnostic `PgDatabaseHandle` directly accepted by `@voidmix/drizzle/pg/query` and repositories. */
  readonly db: PgDatabaseHandle;
  readonly pgliteDb: PgliteDatabase;
  readonly pglite: PGlite;
  exec(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Spins up a real in-process PostgreSQL engine via `@electric-sql/pglite` (zero Docker required).
 * Lazily imports `@electric-sql/pglite` so SQLite-only consumers never need to install it.
 */
export async function createTestPg(options: TestPgOptions = {}): Promise<TestPgHandle> {
  const [{ PGlite: PGliteCtor }, { drizzle: drizzlePglite }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("drizzle-orm/pglite"),
  ]);

  const pglite = new PGliteCtor();
  const pgliteDb = drizzlePglite({ client: pglite });

  if (options.ddl) {
    await pglite.exec(options.ddl);
  }
  if (options.migrationsFolder) {
    const { migrate: migratePglite } = await import("drizzle-orm/pglite/migrator");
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
