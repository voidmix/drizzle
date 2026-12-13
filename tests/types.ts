// Compile-only checks. The negative cases must continue to produce type errors.
import { eq, sql } from "drizzle-orm";
import { pgTable, integer, text } from "drizzle-orm/pg-core";
import { sqliteTable, integer as int, text as sqliteText } from "drizzle-orm/sqlite-core";
import {
  pgFindByIds,
  createPgPivot,
  createPgRepository,
  type PgExecutor,
} from "../src/pg/query.js";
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

export function scopeTypes(pg: PgExecutor) {
  const people = pgTable("people", { id: integer().primaryKey(), name: text() });
  const other = pgTable("other", { id: text().primaryKey() });
  // @ts-expect-error Foreign table
  createPgRepository(pg, people, { idColumn: other.id });
  const repo = createPgRepository(pg, people, { idColumn: people.id }).extend((r) => ({
    named: (name: string) => r.scope(eq(people.name, name)),
    positive: () => r.scope(sql`true`),
  }));
  // @ts-expect-error Unknown cursor key
  repo.cursorPaginate({ orderBy: [{ key: "naem", column: people.name, direction: "asc" }] });
  const names: Promise<(string | null)[]> = repo
    .named("alice")
    .positive()
    .withTx(pg)
    .pluck(people.name);
  return names;
}

export function writeTypes(pg: PgExecutor, client: SqliteClient) {
  const users = pgTable("users", {
    id: integer().primaryKey(),
    name: text().notNull(),
    role: text(),
  });
  const repo = createPgRepository(pg, users, {
    idColumn: users.id,
    writable: { insert: ["id", "name"], update: ["name"] },
  });
  repo.updateById(1, { name: "yes" });
  const batch: Promise<(typeof users.$inferSelect)[]> = repo.batchUpdate(
    [{ id: 1, set: { name: "ok" } }],
    { chunkSize: 10 },
  );
  // @ts-expect-error batch fields must obey the update policy
  repo.batchUpdate([{ id: 1, set: { role: "no" } }]);
  // @ts-expect-error raw lookup must follow the ID type
  pgFindByIds(pg, users, users.id, ["1"]);
  // @ts-expect-error protected field
  repo.updateById(1, { role: "no" });
  // @ts-expect-error protected bulk update field
  repo.updateMany({ where: eq(users.id, 1), set: { role: "no" } });
  // @ts-expect-error protected insert field
  repo.insert({ id: 1, name: "ok", role: "no" });
  repo.findOrCreate({ id: 1 }, { name: "alice" });
  const local = sqliteTable("users", { id: int().primaryKey(), name: sqliteText() });
  const r = client.repo(local, { idColumn: local.id, writable: { update: ["name"] } });
  const localRows: (typeof local.$inferSelect)[] = r.batchUpdate([{ id: 1, set: { name: "ok" } }]);
  // @ts-expect-error numeric IDs only
  r.batchUpdate([{ id: "one", set: { name: "no" } }]);
  // @ts-expect-error protected id
  r.updateById(1, { id: 2 });
  return { batch, localRows };
}

export function pivotTypes(db: PgExecutor) {
  const link = pgTable("link", {
    owner: integer().notNull(),
    target: integer().notNull(),
    label: text(),
  });
  const pivot = createPgPivot(db, link, { ownerColumn: link.owner, relatedColumn: link.target });
  // @ts-expect-error IDs are numeric
  pivot.sync(1, ["2"]);
  return pivot.sync(1, [{ target: 2, label: "ok" }]);
}
