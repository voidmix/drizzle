import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { asc, defineRelations, eq, gt, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  abs,
  caseWhen,
  coalesce,
  contains,
  decrement,
  endsWith,
  increment,
  isDbErrorCode,
  isNotFoundError,
  length,
  nest,
  nullif,
  omitColumns,
  round,
  startsWith,
  substring,
  toSql,
  trim,
  upper,
  whereAll,
  whereAny,
} from "../src/index.js";
import {
  createSqliteClient,
  createSqliteRepository,
  enhanceSqlite,
  formatFtsMatchQuery,
  sqliteBatchInsert,
  sqliteCast,
  sqliteConcat,
  sqliteCountRows,
  sqliteCursorPaginate,
  sqliteDeleteByIds,
  sqliteDeleteWhere,
  sqliteExistsRow,
  sqliteFindByIds,
  sqliteFindManyAndCount,
  sqliteInstr,
  sqliteJsonAgg,
  sqliteJsonObject,
  sqliteUpdateMany,
  sqliteUpsert,
} from "../src/sqlite/index.js";
import { createTestSqlite } from "../src/testing/sqlite.js";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  body: text("body").notNull(),
  author: text("author"),
  views: integer("views").notNull().default(0),
  createdAt: text("created_at").notNull().default("2026-01-01T00:00:00.000Z"),
  updatedAt: text("updated_at").notNull().default("2026-01-01T00:00:00.000Z"),
  deletedAt: text("deleted_at"),
});

const DDL = `
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  author TEXT,
  views INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  deleted_at TEXT
);
CREATE VIRTUAL TABLE notes_fts USING fts5(id UNINDEXED, body);
`;

test("@voidmix/drizzle/sqlite drives built-in node:sqlite + Drizzle v1, WAL, FTS5, transactions, and hot backup()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voidmix-drizzle-sqlite-"));
  try {
    const dbPath = path.join(tmpDir, "app.db");
    const client = createSqliteClient({ path: dbPath });
    client.raw.exec(DDL);

    const journal = client.raw.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    assert.equal(journal.journal_mode.toLowerCase(), "wal");
    const fk = client.raw.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);

    client.transaction(() => {
      client.db
        .insert(notes)
        .values({ id: "n1", slug: "hello", body: "Drizzle Node 24 SQLite", views: 5 })
        .run();
      assert.throws(() => {
        client.transaction(() => {
          client.db.insert(notes).values({ id: "n2", slug: "rollback-me", body: "Temp" }).run();
          throw new Error("rollback inner savepoint");
        });
      });
    });

    const rows = client.db.select().from(notes).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, "n1");

    try {
      client.db.insert(notes).values({ id: "n_dup", slug: "hello", body: "Dup" }).run();
      assert.fail("Expected unique violation");
    } catch (err) {
      assert.equal(isDbErrorCode(err, "UNIQUE_VIOLATION"), true);
    }

    client.raw
      .prepare("INSERT INTO notes_fts (id, body) VALUES (?, ?)")
      .run("n1", "Drizzle Node-24 SQLite: built-in!");
    const safeQuery = formatFtsMatchQuery("Node-24 built-in", { prefix: true });
    const hits = client.raw
      .prepare("SELECT id FROM notes_fts WHERE notes_fts MATCH ?")
      .all(safeQuery) as Array<{ id: string }>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, "n1");

    const backupPath = path.join(tmpDir, "backups", "app-hot.db");
    const pages = await client.backupTo(backupPath);
    assert.ok(pages > 0);
    assert.equal(client.verifyIntegrity().ok, true);

    const verifyClient = createSqliteClient({ path: backupPath, readOnly: true });
    assert.equal(verifyClient.verifyIntegrity().ok, true);
    const backedUpRows = verifyClient.db.select().from(notes).where(eq(notes.id, "n1")).all();
    assert.equal(backedUpRows.length, 1);
    verifyClient.close();
    client.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("@voidmix/drizzle/sqlite batch, upsert, cursorPaginate, updateMany, deleteByIds, SQL & dialect functions", () => {
  const client = createTestSqlite({ ddl: DDL });
  try {
    const seed = Array.from({ length: 6 }, (_, i) => ({
      id: `n_${i + 1}`,
      slug: `slug-${i + 1}`,
      body: `  Body ${i + 1}  `,
      author: i % 2 === 0 ? "zack" : null,
      // Deliberate tie on views=20 for n_2 and n_3
      views: i === 2 ? 20 : (i + 1) * 10,
    }));

    assert.deepEqual(sqliteBatchInsert(client, notes, []), { insertedChunks: 0, totalRows: 0 });
    assert.deepEqual(sqliteBatchInsert(client, notes, seed, { chunkSize: 2 }), {
      insertedChunks: 3,
      totalRows: 6,
    });
    sqliteBatchInsert(client, notes, [seed[0]!], { onConflictDoNothing: true });

    assert.equal(sqliteCountRows(client.db, notes), 6);
    assert.equal(sqliteCountRows(client.db, notes, gt(notes.views, 30)), 3);
    assert.equal(sqliteExistsRow(client.db, notes, eq(notes.slug, "slug-1")), true);
    assert.equal(sqliteExistsRow(client.db, notes, eq(notes.slug, "missing")), false);
    assert.equal(
      sqliteFindByIds(client.db, notes, notes.id, ["n_1", "n_4"], { chunkSize: 1 }).length,
      2,
    );

    const found = sqliteFindManyAndCount(client.db, {
      table: notes,
      where: whereAll(gt(notes.views, 10), undefined),
      orderBy: asc(notes.id),
      limit: 2,
      offset: 1,
    });
    assert.equal(found.total, 5);
    assert.deepEqual(
      found.items.map((r) => r.id),
      ["n_3", "n_4"],
    );

    // Multi-column keyset cursor pagination on SQLite
    const specs = [
      { key: "views", column: notes.views, direction: "desc" as const },
      { key: "id", column: notes.id, direction: "asc" as const },
    ];
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page: {
        items: Array<typeof notes.$inferSelect>;
        nextCursor: string | null;
        hasMore: boolean;
      } = sqliteCursorPaginate(client.db, {
        table: notes,
        orderBy: specs,
        cursor,
        limit: 2,
      });
      collected.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    assert.deepEqual(collected, ["n_6", "n_5", "n_4", "n_2", "n_3", "n_1"]);

    // Upsert
    const upserted = sqliteUpsert(
      client,
      notes,
      [
        { id: "n_1", slug: "slug-1", body: "  Body 1 Updated  ", author: "zack", views: 100 },
        { id: "n_7", slug: "slug-7", body: "Body 7", author: "alice", views: 70 },
      ],
      { target: notes.id, excludeFromUpdate: ["id"], chunkSize: 1 },
    );
    assert.equal(upserted.length, 2);
    assert.equal(upserted[0]?.views, 100);

    // SQL & SQLite dialect expressions + toSql
    const exprQuery = client.db
      .select({
        ...omitColumns(notes, ["body"]),
        upperSlug: upper(notes.slug),
        trimmedBody: trim(notes.body),
        subSlug: substring(notes.slug, 1, 4),
        slugLen: length(notes.slug),
        concatLabel: sqliteConcat(notes.id, ":", notes.slug),
        castViews: sqliteCast<string>(notes.views, "TEXT"),
        dashPos: sqliteInstr(notes.slug, "-"),
        nulledAuthor: nullif(notes.author, "zack"),
        absVal: abs(sql`-7`),
        roundVal: round(sql`3.1415`, 2),
        nested: nest<number>(sql`2 + 3`),
        authorLabel: coalesce(notes.author, "anonymous"),
        popularity: caseWhen([{ when: gt(notes.views, 80), value: "hot" }], "normal"),
      })
      .from(notes)
      .where(whereAny(eq(notes.id, "n_1"), eq(notes.id, "n_2")))
      .orderBy(asc(notes.id));

    assert.ok(toSql(exprQuery).sql.toLowerCase().includes("select"));
    const projected = exprQuery.all();
    assert.equal(projected.length, 2);
    assert.equal("body" in projected[0]!, false);
    assert.equal(projected[0]?.upperSlug, "SLUG-1");
    assert.equal(projected[0]?.trimmedBody, "Body 1 Updated");
    assert.equal(projected[0]?.subSlug, "slug");
    assert.equal(projected[0]?.slugLen, 6);
    assert.equal(projected[0]?.concatLabel, "n_1:slug-1");
    assert.equal(projected[0]?.castViews, "100");
    assert.equal(projected[0]?.dashPos, 5);
    assert.equal(projected[0]?.nulledAuthor, null);
    assert.equal(projected[0]?.absVal, 7);
    assert.equal(projected[0]?.roundVal, 3.14);
    assert.equal(Number(projected[0]?.nested), 5);
    assert.equal(projected[0]?.popularity, "hot");

    // sqliteJsonObject + sqliteJsonAgg (auto-parsed typed objects/arrays matching PG)
    const aggRows = client.db
      .select({
        author: coalesce(notes.author, "anonymous"),
        items: sqliteJsonAgg(sqliteJsonObject({ id: notes.id, slug: notes.slug })),
        slugs: sqliteJsonAgg(notes.slug),
      })
      .from(notes)
      .where(eq(notes.author, "zack"))
      .groupBy(notes.author)
      .all();
    assert.equal(aggRows[0]!.items.length, 3);
    assert.equal(typeof aggRows[0]!.items[0]?.id, "string");
    assert.equal(typeof aggRows[0]!.items[0]?.slug, "string");
    assert.equal(aggRows[0]!.slugs.length, 3);

    const singleObj = client.db
      .select({
        item: sqliteJsonObject({ id: notes.id, views: notes.views }),
        empty: sqliteJsonObject({}),
      })
      .from(notes)
      .where(eq(notes.id, "n_1"))
      .all();
    assert.deepEqual(singleObj[0]!.item, { id: "n_1", views: 100 });
    assert.deepEqual(singleObj[0]!.empty, {});

    const health = client.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(typeof health.latencyMs, "number");

    // sqliteUpdateMany (capped + returning, count), sqliteDeleteByIds, sqliteDeleteWhere
    const capped = sqliteUpdateMany(client, notes, {
      where: gt(notes.views, 10),
      set: { author: "bulk" },
      orderBy: asc(notes.id),
      limit: 2,
      idColumn: notes.id,
      returning: true,
    });
    assert.equal(capped.length, 2);
    assert.equal(
      sqliteUpdateMany(client, notes, {
        where: eq(notes.author, "bulk"),
        set: { author: "bulk2" },
      }),
      2,
    );
    assert.equal(sqliteDeleteByIds(client, notes, notes.id, ["n_6", "n_7"], { chunkSize: 1 }), 2);
    assert.equal(sqliteDeleteWhere(client.db, notes, eq(notes.id, "n_5")), 1);
  } finally {
    client.close();
  }
});

test("@voidmix/drizzle/sqlite repository: inTransaction, chained extend, createdAt, updatedAt, softDelete, search & relations", () => {
  const relations = defineRelations({ notes });
  const client = createTestSqlite({ ddl: DDL, relations });
  try {
    let clockIso = "2026-07-01T10:00:00.000Z";
    const repo = createSqliteRepository(client, notes, {
      idColumn: notes.id,
      createdAtColumn: notes.createdAt,
      updatedAtColumn: notes.updatedAt,
      deletedAtColumn: notes.deletedAt,
      now: () => clockIso,
    })
      .extend((base) => ({
        findBySlug(slug: string) {
          return base.findOne(eq(notes.slug, slug));
        },
      }))
      .extend((base) => ({
        requireBySlug(slug: string) {
          const found = base.findBySlug(slug);
          if (!found) throw new Error("missing");
          return found;
        },
      }));

    const inserted = repo.insert({
      id: "s1",
      slug: "50%_one",
      body: "Hello_World",
      author: "zack",
      views: 10,
    });
    assert.equal(inserted.createdAt, "2026-07-01T10:00:00.000Z");
    assert.equal(repo.requireBySlug("50%_one").id, "s1");

    // Upsert preserves original createdAt while advancing updatedAt
    clockIso = "2026-07-01T10:02:00.000Z";
    const upserted = repo.upsert([
      { id: "s1", slug: "50%_one", body: "Hello_World_v2", author: "zack", views: 10 },
    ]);
    assert.equal(upserted[0]?.createdAt, "2026-07-01T10:00:00.000Z");
    assert.equal(upserted[0]?.updatedAt, "2026-07-01T10:02:00.000Z");

    // Safe LIKE search & atomic increment/decrement
    client.db
      .update(notes)
      .set({ views: increment(notes.views, 4) })
      .where(eq(notes.id, "s1"))
      .run();
    client.db
      .update(notes)
      .set({ views: decrement(notes.views, 1) })
      .where(eq(notes.id, "s1"))
      .run();
    assert.equal(repo.findById("s1")?.views, 13);
    assert.equal(repo.findMany({ where: contains(notes.slug, "50%_") }).length, 1);
    assert.equal(repo.findMany({ where: startsWith(notes.body, "Hello_") }).length, 1);
    assert.equal(repo.findMany({ where: endsWith(notes.body, "_v2") }).length, 1);

    // Drizzle v1 relational query via relations passthrough
    const relRow = client.db.query.notes.findFirst({ where: { id: "s1" } }).sync();
    assert.equal(relRow?.id, "s1");

    // Automatic updatedAt stamping
    clockIso = "2026-07-01T10:05:00.000Z";
    const updated = repo.updateByIdOrThrow("s1", { body: "Updated" });
    assert.equal(updated.updatedAt, "2026-07-01T10:05:00.000Z");

    // NotFoundError assertions
    assert.throws(() => repo.findByIdOrThrow("missing"), isNotFoundError);
    assert.throws(() => repo.findOneOrThrow(eq(notes.slug, "missing")), isNotFoundError);
    assert.throws(() => repo.updateByIdOrThrow("missing", { body: "x" }), isNotFoundError);

    // inTransaction rollback
    assert.throws(() => {
      repo.inTransaction((txRepo) => {
        txRepo.insert({ id: "s_rb", slug: "rb", body: "Temp", views: 1 });
        assert.equal(txRepo.findBySlug("rb")?.id, "s_rb");
        throw new Error("rollback");
      });
    });
    assert.equal(repo.findById("s_rb"), null);

    // Soft delete + includeDeleted + restore
    clockIso = "2026-07-01T10:10:00.000Z";
    const deleted = repo.softDeleteById("s1");
    assert.equal(deleted?.deletedAt, "2026-07-01T10:10:00.000Z");
    assert.equal(repo.findById("s1"), null);
    assert.equal(repo.count(), 0);
    assert.equal(repo.findById("s1", { includeDeleted: true })?.id, "s1");
    assert.equal(repo.count(undefined, { includeDeleted: true }), 1);

    const restored = repo.restoreById("s1");
    assert.equal(restored?.deletedAt, null);
    assert.equal(repo.count(), 1);

    // cursorPaginate + updateMany + deleteByIds
    repo.batchInsert([
      { id: "s2", slug: "two", body: "B2", views: 20 },
      { id: "s3", slug: "three", body: "B3", views: 30 },
    ]);
    const page1 = repo.cursorPaginate({
      orderBy: [{ key: "views", column: notes.views, direction: "asc" }],
      limit: 2,
    });
    assert.deepEqual(
      page1.items.map((r) => r.id),
      ["s1", "s2"],
    );
    assert.equal(page1.hasMore, true);

    const page2 = repo.cursorPaginate({
      orderBy: [{ key: "views", column: notes.views, direction: "asc" }],
      cursor: page1.nextCursor,
      limit: 2,
    });
    assert.deepEqual(
      page2.items.map((r) => r.id),
      ["s3"],
    );
    assert.equal(page2.hasMore, false);

    assert.equal(repo.findByIds(["s1", "s3"]).length, 2);
    assert.equal(repo.updateMany({ where: gt(notes.views, 15), set: { author: "top" } }), 2);
    assert.equal(repo.deleteByIds(["s2", "s3"]), 2);
    assert.equal(repo.deleteWhere(eq(notes.id, "s1")), 1);
    assert.equal(repo.count(), 0);

    // client.repo() & enhanceSqlite() + upsertOne + existsById
    const directRepo = client.repo(notes, { idColumn: notes.id });
    const one = directRepo.upsertOne({ id: "u1", slug: "u-one", body: "First", views: 1 });
    assert.equal(one.id, "u1");
    assert.equal(directRepo.existsById("u1"), true);
    const oneUpdated = directRepo.upsertOne({ id: "u1", slug: "u-one", body: "Second", views: 2 });
    assert.equal(oneUpdated.body, "Second");

    const enhanced = enhanceSqlite(client);
    assert.equal(enhanced.count(notes), 1);
    assert.equal(
      enhanced.inTransaction((tx) => tx.exists(notes, eq(notes.id, "u1"))),
      true,
    );
  } finally {
    client.close();
  }
});

test("SQLite preserves the original constraint error after automatic rollback", () => {
  const client = createTestSqlite({
    ddl: "CREATE TABLE auto_rollback(id INTEGER PRIMARY KEY); INSERT INTO auto_rollback VALUES(1)",
  });
  try {
    const duplicate = () => client.raw.exec("INSERT OR ROLLBACK INTO auto_rollback VALUES(1)");
    for (const operation of [duplicate, () => client.transaction(duplicate)]) {
      assert.throws(() => client.transaction(operation), /UNIQUE constraint failed/);
      assert.equal(
        client.transaction(() => 42),
        42,
      );
    }
  } finally {
    client.close();
  }
});
