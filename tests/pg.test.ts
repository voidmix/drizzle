import assert from "node:assert/strict";
import test from "node:test";
import { asc, eq, gt } from "drizzle-orm";
import { integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import {
  caseWhen,
  coalesce,
  isDbErrorCode,
  lower,
  normalizeDbError,
  omitColumns,
  whereAll,
  whereAny,
} from "../src/index.js";
import {
  createPgRepository,
  pgBatchInsert,
  pgCountRows,
  pgExistsRow,
  pgFindManyAndCount,
  pgJsonAgg,
  pgJsonObject,
  pgUpsert,
} from "../src/pg.js";
import { createTestPg } from "../src/testing.js";

const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    secret: text("secret").notNull(),
    nickname: text("nickname"),
    score: integer("score").notNull().default(0),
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
  name TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT 'hidden',
  nickname TEXT,
  score INTEGER NOT NULL DEFAULT 0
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
      secret: "s3cr3t",
      score: 10,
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
        secret: "x",
        score: 0,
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

test("@voidmix/drizzle/pg batchInsert, upsert, count, exists, findManyAndCount, JSON agg, SQL helpers, and repository", async () => {
  const pg = await createTestPg({ ddl: DDL });
  try {
    // 1. Batch insert across multiple chunks
    const seed = Array.from({ length: 7 }, (_, i) => ({
      id: `acc_${i + 1}`,
      email: `User${i + 1}@Voidmix.com`,
      name: `User ${i + 1}`,
      secret: `secret_${i + 1}`,
      nickname: i % 2 === 0 ? `nick_${i + 1}` : null,
      score: (i + 1) * 10,
    }));

    const emptyBatch = await pgBatchInsert(pg.db, accounts, []);
    assert.deepEqual(emptyBatch, { insertedChunks: 0, totalRows: 0 });

    const batchRes = await pgBatchInsert(pg.db, accounts, seed, { chunkSize: 3 });
    assert.deepEqual(batchRes, { insertedChunks: 3, totalRows: 7 });

    // Duplicate insert with onConflictDoNothing does not fail
    const dupRes = await pgBatchInsert(pg.db, accounts, [seed[0]!], {
      onConflictDoNothing: true,
    });
    assert.equal(dupRes.totalRows, 1);

    // 2. Count, exists, findManyAndCount
    assert.equal(await pgCountRows(pg.db, accounts), 7);
    assert.equal(await pgCountRows(pg.db, accounts, gt(accounts.score, 40)), 3);
    assert.equal(await pgExistsRow(pg.db, accounts, eq(accounts.id, "acc_1")), true);
    assert.equal(await pgExistsRow(pg.db, accounts, eq(accounts.id, "acc_999")), false);

    const paged = await pgFindManyAndCount(pg.db, {
      table: accounts,
      where: whereAll(gt(accounts.score, 20), undefined),
      orderBy: asc(accounts.score),
      limit: 2,
      offset: 1,
    });
    assert.equal(paged.total, 5);
    assert.deepEqual(
      paged.items.map((r) => r.id),
      ["acc_4", "acc_5"],
    );

    // 3. Upsert updates existing and inserts new in one call
    const upserted = await pgUpsert(
      pg.db,
      accounts,
      [
        {
          id: "acc_1",
          email: "user1@voidmix.com",
          name: "User One Updated",
          secret: "secret_1_new",
          nickname: "zack",
          score: 99,
        },
        {
          id: "acc_8",
          email: "user8@voidmix.com",
          name: "User 8",
          secret: "secret_8",
          nickname: null,
          score: 80,
        },
      ],
      { target: accounts.id, excludeFromUpdate: ["id"], chunkSize: 1 },
    );
    assert.equal(upserted.length, 2);
    assert.equal(upserted[0]?.name, "User One Updated");
    assert.equal(upserted[0]?.score, 99);
    assert.equal(await pgCountRows(pg.db, accounts), 8);

    // 4. omitColumns + caseWhen + coalesce + lower + whereAny
    const projected = await pg.db
      .select({
        ...omitColumns(accounts, ["secret"]),
        lowerEmail: lower(accounts.email),
        display: coalesce(accounts.nickname, accounts.name),
        tier: caseWhen([{ when: gt(accounts.score, 75), value: "gold" }], "standard"),
      })
      .from(accounts)
      .where(whereAny(eq(accounts.id, "acc_1"), eq(accounts.id, "acc_2")))
      .orderBy(asc(accounts.id));

    assert.equal(projected.length, 2);
    assert.equal("secret" in projected[0]!, false);
    assert.equal(projected[0]?.lowerEmail, "user1@voidmix.com");
    assert.equal(projected[0]?.display, "zack");
    assert.equal(projected[0]?.tier, "gold");
    assert.equal(projected[1]?.display, "User 2");
    assert.equal(projected[1]?.tier, "standard");

    // 5. pgJsonObject + pgJsonAgg
    await pgBatchInsert(pg.db, projects, [
      { id: "p1", accountId: "acc_1", title: "Alpha" },
      { id: "p2", accountId: "acc_1", title: "Beta" },
    ]);

    const grouped = await pg.db
      .select({
        accountId: projects.accountId,
        items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
      })
      .from(projects)
      .groupBy(projects.accountId);

    assert.equal(grouped.length, 1);
    assert.equal(grouped[0]?.accountId, "acc_1");
    assert.equal(grouped[0]?.items.length, 2);

    // 6. Typed createPgRepository CRUD + paginate + upsert
    const repo = createPgRepository(pg.db, accounts, { idColumn: accounts.id });
    const inserted = await repo.insert({
      id: "acc_repo",
      email: "repo@voidmix.com",
      name: "Repo User",
      secret: "s",
      nickname: null,
      score: 50,
    });
    assert.equal(inserted.id, "acc_repo");
    assert.equal((await repo.findById("acc_repo"))?.name, "Repo User");
    assert.equal((await repo.findOne(eq(accounts.email, "repo@voidmix.com")))?.id, "acc_repo");
    assert.equal(await repo.exists(eq(accounts.id, "acc_repo")), true);

    const updated = await repo.updateById("acc_repo", { name: "Repo User v2", score: 77 });
    assert.equal(updated?.name, "Repo User v2");
    assert.equal(updated?.score, 77);

    const page1 = await repo.paginate({
      page: 1,
      pageSize: 4,
      orderBy: asc(accounts.id),
    });
    assert.equal(page1.items.length, 4);
    assert.equal(page1.total, 9);
    assert.equal(page1.hasNext, true);
    assert.equal(page1.hasPrev, false);

    const repoUpserted = await repo.upsert([
      {
        id: "acc_repo",
        email: "repo@voidmix.com",
        name: "Repo User v3",
        secret: "s2",
        nickname: "rv3",
        score: 88,
      },
    ]);
    assert.equal(repoUpserted[0]?.name, "Repo User v3");

    assert.equal(await repo.deleteById("acc_repo"), true);
    assert.equal(await repo.deleteById("acc_repo"), false);
    assert.equal(await repo.findById("acc_repo"), null);
  } finally {
    await pg.close();
  }
});
