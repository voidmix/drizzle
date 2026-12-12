// Compile-only checks. The negative cases must continue to produce type errors.
import { eq, sql } from "drizzle-orm";
import { pgTable, integer, text } from "drizzle-orm/pg-core";
import { sqliteTable, integer as int, text as sqliteText } from "drizzle-orm/sqlite-core";
import { createPgRepository, type PgExecutor } from "../src/pg/query.js";
import { enhanceSqlite, type SqliteClient } from "../src/sqlite/index.js";

export function checkRepositoryTypes(pg: PgExecutor, client: SqliteClient) {
  const users = pgTable("users", { id: integer().primaryKey(), name: text().notNull() });
  const repo = createPgRepository(pg, users, { idColumn: users.id })
    .extend((base) => ({ byId: (id: number) => base.findById(id) }))
    .extend((base) => ({ read: () => base.byId(1) }))
    .withTx(pg);
  const where = eq(users.id, 1);
  // @ts-expect-error IDs follow the column type
  repo.byId("1");
  // @ts-expect-error IDs follow the column type
  repo.findById("1");
  // @ts-expect-error No unknown patch keys
  repo.updateMany({ where, set: { naem: "oops" } });
  // @ts-expect-error Invalid value for a text column
  repo.updateMany({ where, set: { name: 42 } });
  const count: Promise<number> = repo.updateMany({
    where,
    set: { name: sql`upper(${users.name})` },
  });
  const rows: Promise<(typeof users.$inferSelect)[]> = repo.updateMany({
    where,
    set: { name: "ok" },
    returning: true,
  });
  const sq = sqliteTable("users", { id: int().primaryKey(), name: sqliteText() });
  const local = client.repo(sq, { idColumn: sq.id });
  // @ts-expect-error SQLite transactions are synchronous
  client.transaction(async () => 42);
  // @ts-expect-error SQLite transactions are synchronous
  local.inTransaction(async (tx) => tx.findById(1));
  // @ts-expect-error Also reject ordinary functions returning promises
  enhanceSqlite(client).inTransaction(() => Promise.resolve(1));
  // @ts-expect-error Invalid SQLite update column
  local.updateMany({ where: eq(sq.id, 1), set: { oops: 1 } });
  const value: number = local.inTransaction((tx) => tx.count());
  return { count, rows, value, read: repo.read() };
}
