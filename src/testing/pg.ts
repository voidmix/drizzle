import type { PGlite } from "@electric-sql/pglite";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import type { DrizzlePgConfig } from "drizzle-orm/pg-core";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PgDatabaseHandle } from "../pg/queries.js";

export interface TestPgOptions<TRelations extends AnyRelations = EmptyRelations> {
  /** Optional raw SQL DDL executed immediately on startup. */
  ddl?: string | undefined;
  /** Optional Drizzle Kit migrations folder applied via `drizzle-orm/pglite/migrator`. */
  migrationsFolder?: string | undefined;
  /** Optional Drizzle v1 `defineRelations(...)` object for typed `db.query.*` relational queries. */
  relations?: TRelations | undefined;
  /** Optional Drizzle query logger. */
  logger?: DrizzlePgConfig<TRelations>["logger"] | undefined;
}

export interface TestPgHandle<TRelations extends AnyRelations = EmptyRelations> {
  /** Driver-agnostic `PgDatabaseHandle` directly accepted by `@voidmix/drizzle/pg/query` and repositories. */
  readonly db: PgDatabaseHandle<TRelations>;
  readonly pgliteDb: PgliteDatabase<TRelations>;
  readonly pglite: PGlite;
  exec(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Spins up a real in-process PostgreSQL engine via `@electric-sql/pglite` (zero Docker required).
 * Lazily imports `@electric-sql/pglite` so SQLite-only consumers never need to install it.
 */
export async function createTestPg<TRelations extends AnyRelations = EmptyRelations>(
  options: TestPgOptions<TRelations> = {},
): Promise<TestPgHandle<TRelations>> {
  const [{ PGlite: PGliteCtor }, { drizzle: drizzlePglite }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("drizzle-orm/pglite"),
  ]);

  const pglite = new PGliteCtor();
  try {
    const pgliteDb = drizzlePglite({
      client: pglite,
      ...(options.relations !== undefined ? { relations: options.relations } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    }) as PgliteDatabase<TRelations>;

    if (options.ddl) {
      await pglite.exec(options.ddl);
    }
    if (options.migrationsFolder) {
      const { migrate: migratePglite } = await import("drizzle-orm/pglite/migrator");
      await migratePglite(pgliteDb, { migrationsFolder: options.migrationsFolder });
    }

    return {
      db: pgliteDb as unknown as PgDatabaseHandle<TRelations>,
      pgliteDb,
      pglite,
      async exec(sqlText: string) {
        await pglite.exec(sqlText);
      },
      async close() {
        await pglite.close();
      },
    };
  } catch (error) {
    await pglite.close();
    throw error;
  }
}
export { assertRowCount, defineFactory, defineSeeder } from "./factory.js";
