import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { isDbErrorCode } from "../src/index.js";
import { createSqliteClient, formatFtsMatchQuery } from "../src/sqlite.js";
import { createTestSqlite } from "../src/testing.js";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  body: text("body").notNull(),
});

const DDL = `
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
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
        .values({ id: "n1", slug: "hello", body: "Drizzle Node 24 SQLite" })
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

test("@voidmix/drizzle/testing createTestSqlite creates fast :memory: database", () => {
  const client = createTestSqlite({ ddl: DDL });
  client.db.insert(notes).values({ id: "mem1", slug: "mem", body: "fast" }).run();
  assert.equal(client.db.select().from(notes).all().length, 1);
  client.close();
});
