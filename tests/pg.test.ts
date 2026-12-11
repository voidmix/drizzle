import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { isDbErrorCode, normalizeDbError } from "../src/index.js";
import { createTestPg } from "../src/testing.js";

const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
  },
  (t) => [uniqueIndex("idx_accounts_email").on(t.email)],
);

const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
});

const DDL = `
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL
);
`;

test("@voidmix/drizzle/testing createTestPg runs real PostgreSQL Drizzle v1 queries and normalizes constraint errors", async () => {
  const pg = await createTestPg({ ddl: DDL });
  try {
    await pg.db.insert(accounts).values({
      id: "acc_1",
      email: "zack@voidmix.com",
      name: "Zack",
    });

    await pg.db.insert(projects).values({
      id: "proj_1",
      accountId: "acc_1",
      title: "Voidmix Drizzle",
    });

    // Unique email violation normalized cleanly from real PGlite + Drizzle error
    try {
      await pg.db.insert(accounts).values({
        id: "acc_2",
        email: "zack@voidmix.com",
        name: "Duplicate",
      });
      assert.fail("Expected unique violation");
    } catch (err) {
      assert.equal(isDbErrorCode(err, "UNIQUE_VIOLATION"), true);
      assert.equal(normalizeDbError(err).dialect, "postgresql");
    }

    // Foreign key violation normalized cleanly
    try {
      await pg.db.insert(projects).values({
        id: "proj_orphan",
        accountId: "acc_missing",
        title: "Orphan",
      });
      assert.fail("Expected foreign key violation");
    } catch (err) {
      assert.equal(isDbErrorCode(err, "FOREIGN_KEY_VIOLATION"), true);
    }

    // Cascade delete works
    await pg.db.delete(accounts).where(eq(accounts.id, "acc_1"));
    const remaining = await pg.db.select().from(projects);
    assert.equal(remaining.length, 0);
  } finally {
    await pg.close();
  }
});
