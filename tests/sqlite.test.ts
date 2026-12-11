import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { asc, eq, gt } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  caseWhen,
  coalesce,
  isDbErrorCode,
  omitColumns,
  upper,
  whereAll,
  whereAny,
} from "../src/index.js";
import {
  createSqliteClient,
  createSqliteRepository,
  formatFtsMatchQuery,
  sqliteBatchInsert,
  sqliteCountRows,
  sqliteExistsRow,
  sqliteFindManyAndCount,
  sqliteJsonAgg,
  sqliteJsonObject,
  sqliteUpsert,
} from "../src/sqlite.js";
import { createTestSqlite } from "../src/testing.js";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  body: text("body").notNull(),
  author: text("author"),
  views: integer("views").notNull().default(0),
});

const DDL = `
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  author TEXT,
  views INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE notes_fts USING fts5(id UNINDEXED, body);
`;

test("@voidmix/drizzle/sqlite drives Node 24 node:sqlite + Drizzle v1, WAL, FTS5, transactions, and hot backup()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voidmix-drizzle-sqlite-"));
  try {
    const dbPath = path.join(tmpDir, "app.db");
    const client = createSqliteClient({ path: dbPath });
    client.raw.exec(DDL);

    // Verify WAL & foreign_keys pragmas applied automatically
    const journal = client.raw.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    assert.equal(journal.journal_mode.toLowerCase(), "wal");
    const fk = client.raw.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);

    // Nested savepoint rollback inside transaction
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

    // Unique constraint normalized across Drizzle + node:sqlite
    try {
      client.db.insert(notes).values({ id: "n_dup", slug: "hello", body: "Dup" }).run();
      assert.fail("Expected unique violation");
    } catch (err) {
      assert.equal(isDbErrorCode(err, "UNIQUE_VIOLATION"), true);
    }

    // Escape hatch to raw DatabaseSync for FTS5
    client.raw
      .prepare("INSERT INTO notes_fts (id, body) VALUES (?, ?)")
      .run("n1", "Drizzle Node-24 SQLite: built-in!");
    const safeQuery = formatFtsMatchQuery("Node-24 built-in", { prefix: true });
    const hits = client.raw
      .prepare("SELECT id FROM notes_fts WHERE notes_fts MATCH ?")
      .all(safeQuery) as Array<{ id: string }>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, "n1");

    // Online hot backup + integrity check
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

test("@voidmix/drizzle/sqlite batchInsert, upsert, count, exists, findManyAndCount, JSON agg, SQL helpers, and repository", () => {
  const client = createTestSqlite({ ddl: DDL });
  try {
    // 1. Batch insert across chunks
    const seed = Array.from({ length: 6 }, (_, i) => ({
      id: `n_${i + 1}`,
      slug: `slug-${i + 1}`,
      body: `Body ${i + 1}`,
      author: i % 2 === 0 ? "zack" : null,
      views: (i + 1) * 10,
    }));

    assert.deepEqual(sqliteBatchInsert(client, notes, []), { insertedChunks: 0, totalRows: 0 });
    const batchRes = sqliteBatchInsert(client, notes, seed, { chunkSize: 2 });
    assert.deepEqual(batchRes, { insertedChunks: 3, totalRows: 6 });

    // Duplicate with onConflictDoNothing
    sqliteBatchInsert(client, notes, [seed[0]!], { onConflictDoNothing: true });

    // 2. Count, exists, findManyAndCount
    assert.equal(sqliteCountRows(client.db, notes), 6);
    assert.equal(sqliteCountRows(client.db, notes, gt(notes.views, 30)), 3);
    assert.equal(sqliteExistsRow(client.db, notes, eq(notes.slug, "slug-1")), true);
    assert.equal(sqliteExistsRow(client.db, notes, eq(notes.slug, "missing")), false);

    const found = sqliteFindManyAndCount(client.db, {
      table: notes,
      where: whereAll(gt(notes.views, 20), undefined),
      orderBy: asc(notes.views),
      limit: 2,
      offset: 1,
    });
    assert.equal(found.total, 4);
    assert.deepEqual(
      found.items.map((r) => r.id),
      ["n_4", "n_5"],
    );

    // 3. Upsert existing + insert new
    const upserted = sqliteUpsert(
      client,
      notes,
      [
        { id: "n_1", slug: "slug-1", body: "Body 1 Updated", author: "zack", views: 100 },
        { id: "n_7", slug: "slug-7", body: "Body 7", author: "alice", views: 70 },
      ],
      { target: notes.id, excludeFromUpdate: ["id"], chunkSize: 1 },
    );
    assert.equal(upserted.length, 2);
    assert.equal(upserted[0]?.body, "Body 1 Updated");
    assert.equal(upserted[0]?.views, 100);
    assert.equal(sqliteCountRows(client.db, notes), 7);

    // 4. omitColumns + caseWhen + coalesce + upper + whereAny
    const projected = client.db
      .select({
        ...omitColumns(notes, ["body"]),
        upperSlug: upper(notes.slug),
        authorLabel: coalesce(notes.author, "anonymous"),
        popularity: caseWhen([{ when: gt(notes.views, 80), value: "hot" }], "normal"),
      })
      .from(notes)
      .where(whereAny(eq(notes.id, "n_1"), eq(notes.id, "n_2")))
      .orderBy(asc(notes.id))
      .all();

    assert.equal(projected.length, 2);
    assert.equal("body" in projected[0]!, false);
    assert.equal(projected[0]?.upperSlug, "SLUG-1");
    assert.equal(projected[0]?.authorLabel, "zack");
    assert.equal(projected[0]?.popularity, "hot");
    assert.equal(projected[1]?.authorLabel, "anonymous");
    assert.equal(projected[1]?.popularity, "normal");

    // 5. sqliteJsonObject + sqliteJsonAgg
    const aggRows = client.db
      .select({
        author: coalesce(notes.author, "anonymous"),
        itemsJson: sqliteJsonAgg(sqliteJsonObject({ id: notes.id, slug: notes.slug })),
      })
      .from(notes)
      .where(eq(notes.author, "zack"))
      .groupBy(notes.author)
      .all();

    assert.equal(aggRows.length, 1);
    const parsed = JSON.parse(aggRows[0]!.itemsJson) as Array<{ id: string; slug: string }>;
    assert.equal(parsed.length, 3);
    assert.ok(parsed.some((item) => item.id === "n_1" && item.slug === "slug-1"));

    // 6. Typed createSqliteRepository CRUD + paginate + upsert
    const repo = createSqliteRepository(client, notes, { idColumn: notes.id });
    const inserted = repo.insert({
      id: "n_repo",
      slug: "repo-note",
      body: "Initial",
      author: "zack",
      views: 15,
    });
    assert.equal(inserted.id, "n_repo");
    assert.equal(repo.findById("n_repo")?.slug, "repo-note");
    assert.equal(repo.findOne(eq(notes.slug, "repo-note"))?.id, "n_repo");
    assert.equal(repo.exists(eq(notes.id, "n_repo")), true);

    const updated = repo.updateById("n_repo", { body: "Updated", views: 42 });
    assert.equal(updated?.body, "Updated");
    assert.equal(updated?.views, 42);

    const page1 = repo.paginate({ page: 1, pageSize: 3, orderBy: asc(notes.id) });
    assert.equal(page1.items.length, 3);
    assert.equal(page1.total, 8);
    assert.equal(page1.hasNext, true);
    assert.equal(page1.hasPrev, false);

    const repoUpserted = repo.upsert([
      { id: "n_repo", slug: "repo-note", body: "Upserted", author: "zack", views: 99 },
    ]);
    assert.equal(repoUpserted[0]?.body, "Upserted");

    assert.equal(repo.deleteById("n_repo"), true);
    assert.equal(repo.deleteById("n_repo"), false);
    assert.equal(repo.findById("n_repo"), null);
  } finally {
    client.close();
  }
});
