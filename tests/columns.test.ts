import assert from "node:assert/strict";
import test from "node:test";
import { sql } from "drizzle-orm";
import { integer as pgInt, pgTable } from "drizzle-orm/pg-core";
import { sqliteTable, integer, text, blob } from "drizzle-orm/sqlite-core";
import { pgUpsert } from "../src/pg/query.js";
import { conflictUpdateColumns } from "../src/sql/columns.js";
import { sqliteJsonAgg, sqliteJsonObject } from "../src/sqlite/query.js";
import { createTestPg } from "../src/testing/pg.js";
import { createTestSqlite } from "../src/testing/sqlite.js";

test("SQLite lifecycle stamps adapt to each column and use a single reading per write", () => {
  const table = sqliteTable("events", {
    id: integer().primaryKey(),
    created: integer({ mode: "timestamp_ms" }),
    updated: text(),
    deleted: integer({ mode: "timestamp" }),
  });
  const c = createTestSqlite({
    ddl: "create table events(id integer primary key, created integer, updated text, deleted integer)",
  });
  try {
    const opts = {
      idColumn: table.id,
      createdAtColumn: table.created,
      updatedAtColumn: table.updated,
      deletedAtColumn: table.deleted,
    };
    const repo = c.repo(table, opts);
    const first = repo.insert({ id: 1 });
    assert.ok(first.created instanceof Date);
    assert.equal(first.created.toISOString(), first.updated);
    const deleted = repo.softDeleteById(1);
    assert.ok(deleted?.deleted instanceof Date);
    assert.equal(deleted.deleted.getTime(), Math.floor(Date.parse(deleted.updated!) / 1000) * 1000);
    assert.equal(repo.restoreById(1)?.deleted, null);
    let tick = 0;
    const fixed = c.repo(table, {
      ...opts,
      now: () => new Date(1700000000123 + tick++).toISOString(),
    });
    const inserted = fixed.insert({ id: 2, created: undefined, updated: undefined });
    assert.equal(inserted.created?.toISOString(), inserted.updated);
    assert.equal(tick, 1);
    assert.equal(
      fixed.updateById(2, { updated: undefined })?.updated,
      new Date(1700000000124).toISOString(),
    );
    assert.equal(fixed.insert({ id: 3, created: null }).created, null);
  } finally {
    c.close();
  }
});

test("SQLite upserts let the database compute generated fields", () => {
  const table = sqliteTable("line", {
    id: integer().primaryKey(),
    qty: integer(),
    total: integer().generatedAlwaysAs(sql`qty*2`),
  });
  const c = createTestSqlite({
    ddl: "create table line(id integer primary key,qty integer,total integer generated always as(qty*2))",
  });
  try {
    const repo = c.repo(table, { idColumn: table.id });
    assert.equal(repo.upsertOne({ id: 1, qty: 2 }).total, 4);
    assert.equal(repo.upsertOne({ id: 1, qty: 3 }).total, 6);
  } finally {
    c.close();
  }
});

test("PG upserts omit computed columns and GENERATED ALWAYS identity columns", async () => {
  const table = pgTable("line", {
    id: pgInt().generatedAlwaysAsIdentity().primaryKey(),
    code: pgInt().notNull().unique(),
    qty: pgInt(),
    total: pgInt().generatedAlwaysAs(sql`qty*2`),
  });
  assert.deepEqual(Object.keys(conflictUpdateColumns(table)), ["code", "qty"]);
  const pg = await createTestPg({
    ddl: "create table line(id integer generated always as identity primary key,code integer not null unique,qty integer,total integer generated always as(qty*2) stored)",
  });
  try {
    const [initial] = await pgUpsert(pg.db, table, [{ code: 1, qty: 2 }], { target: table.code });
    const [updated] = await pgUpsert(pg.db, table, [{ code: 1, qty: 3 }], { target: table.code });
    assert.equal(updated?.id, initial?.id);
    assert.equal(updated?.total, 6);
  } finally {
    await pg.close();
  }
});

test("SQLite JSON helpers embed TEXT and BLOB JSON as values without quoting them twice", () => {
  const table = sqliteTable("docs", {
    body: text({ mode: "json" }),
    extra: blob({ mode: "json" }),
  });
  const c = createTestSqlite({ ddl: "create table docs(body text,extra blob)" });
  try {
    const row = { body: { a: 1 }, extra: [false, "ok"] };
    c.db.insert(table).values(row).run();
    const [actual] = c.db
      .select({
        body: sqliteJsonAgg(table.body),
        extra: sqliteJsonAgg(table.extra),
        all: sqliteJsonAgg(sqliteJsonObject({ body: table.body, extra: table.extra })),
      })
      .from(table)
      .all();
    assert.deepEqual(actual, { body: [row.body], extra: [row.extra], all: [row] });
  } finally {
    c.close();
  }
});
