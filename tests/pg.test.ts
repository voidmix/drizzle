import assert from "node:assert/strict";
import test from "node:test";
import { asc, defineRelations, eq, gt, sql } from "drizzle-orm";
import { integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import {
  abs,
  caseWhen,
  ceil,
  coalesce,
  concatWithSeparator,
  contains,
  currentDate,
  decrement,
  endsWith,
  floor,
  increment,
  isDbErrorCode,
  isNotFoundError,
  length,
  lower,
  mod,
  nest,
  normalizeDbError,
  nullif,
  omitColumns,
  power,
  round,
  sqrt,
  startsWith,
  substring,
  toSql,
  trim,
  whereAll,
  whereAny,
} from "../src/index.js";
import {
  createPgRepository,
  enhancePg,
  pgBatchInsert,
  pgCast,
  pgConcat,
  pgCountRows,
  pgCursorPaginate,
  pgDeleteByIds,
  pgDeleteWhere,
  pgExistsRow,
  pgFindByIds,
  pgFindManyAndCount,
  pgIContains,
  pgIEndsWith,
  pgIStartsWith,
  pgJsonAgg,
  pgJsonbAgg,
  pgJsonbContains,
  pgJsonbHasKey,
  pgJsonObject,
  pgRowToJson,
  pgTryWithAdvisoryLock,
  pgUpdateMany,
  pgUpsert,
  pgWithAdvisoryLock,
} from "../src/pg/query.js";
import { createTestPg } from "../src/testing/pg.js";

const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    secret: text("secret").notNull(),
    nickname: text("nickname"),
    score: integer("score").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    deletedAt: timestamp("deleted_at"),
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
  score INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP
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

    await pg.db.delete(accounts).where(eq(accounts.id, "acc_1"));
    const remaining = await pg.db.select().from(projects);
    assert.equal(remaining.length, 0);
  } finally {
    await pg.close();
  }
});

test("@voidmix/drizzle/pg batch, upsert, keyset cursor, updateMany, deleteByIds, SQL & dialect functions", async () => {
  const pg = await createTestPg({ ddl: DDL });
  try {
    const baseTime = Date.parse("2026-06-01T00:00:00.000Z");
    const seed = Array.from({ length: 7 }, (_, i) => ({
      id: `acc_${i + 1}`,
      email: `  User${i + 1}@Voidmix.com  `,
      name: `User ${i + 1}`,
      secret: `secret_${i + 1}`,
      nickname: i % 2 === 0 ? `nick_${i + 1}` : null,
      score: (i + 1) * 10,
      // Deliberate timestamp tie on acc_2 & acc_3 to exercise multi-column keyset tie-breaker!
      createdAt: new Date(baseTime + (i === 2 ? 1 : i) * 1000),
      updatedAt: new Date(baseTime),
    }));

    assert.deepEqual(await pgBatchInsert(pg.db, accounts, []), { insertedChunks: 0, totalRows: 0 });
    assert.deepEqual(await pgBatchInsert(pg.db, accounts, seed, { chunkSize: 3 }), {
      insertedChunks: 3,
      totalRows: 7,
    });
    await pgBatchInsert(pg.db, accounts, [seed[0]!], { onConflictDoNothing: true });

    // Count, exists, findByIds, findManyAndCount
    assert.equal(await pgCountRows(pg.db, accounts), 7);
    assert.equal(await pgCountRows(pg.db, accounts, gt(accounts.score, 40)), 3);
    assert.equal(await pgExistsRow(pg.db, accounts, eq(accounts.id, "acc_1")), true);
    assert.equal(await pgExistsRow(pg.db, accounts, eq(accounts.id, "acc_999")), false);

    assert.deepEqual(await pgFindByIds(pg.db, accounts, accounts.id, []), []);
    const foundByIds = await pgFindByIds(
      pg.db,
      accounts,
      accounts.id,
      ["acc_1", "acc_3", "acc_1"],
      {
        chunkSize: 1,
      },
    );
    assert.deepEqual(foundByIds.map((r) => r.id).sort(), ["acc_1", "acc_3"]);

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

    // Multi-column keyset cursor pagination with real PostgreSQL timestamp + tie-breaker id
    const cursorSpecs = [
      { key: "createdAt", column: accounts.createdAt, direction: "desc" as const },
      { key: "id", column: accounts.id, direction: "asc" as const },
    ];
    const seenIds: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page: {
        items: Array<typeof accounts.$inferSelect>;
        nextCursor: string | null;
        hasMore: boolean;
      } = await pgCursorPaginate(pg.db, {
        table: accounts,
        orderBy: cursorSpecs,
        cursor,
        limit: 3,
      });
      seenIds.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    assert.deepEqual(seenIds, ["acc_7", "acc_6", "acc_5", "acc_4", "acc_2", "acc_3", "acc_1"]);

    // Upsert updates existing and inserts new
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
          createdAt: new Date(baseTime),
          updatedAt: new Date(baseTime + 9000),
        },
        {
          id: "acc_8",
          email: "user8@voidmix.com",
          name: "User 8",
          secret: "secret_8",
          nickname: null,
          score: 80,
          createdAt: new Date(baseTime + 8000),
          updatedAt: new Date(baseTime + 8000),
        },
      ],
      { target: accounts.id, excludeFromUpdate: ["id"], chunkSize: 1 },
    );
    assert.equal(upserted.length, 2);
    assert.equal(upserted[0]?.name, "User One Updated");
    assert.equal(upserted[0]?.score, 99);

    // Universal & PG dialect SQL functions + toSql
    const exprQuery = pg.db
      .select({
        ...omitColumns(accounts, ["secret"]),
        trimmedLower: lower(trim(accounts.email)),
        sub: substring(accounts.name, 1, 4),
        nameLen: length(accounts.name),
        ws: concatWithSeparator(":", accounts.id, accounts.name),
        concat: pgConcat(accounts.id, "-", accounts.name),
        castScore: pgCast<string>(accounts.score, "text"),
        nulled: nullif(accounts.nickname, "zack"),
        absVal: abs(sql`-42`),
        ceilVal: ceil(sql`2.1`),
        floorVal: floor(sql`2.9`),
        roundVal: round(sql`2.567`, 1),
        modVal: mod(accounts.score, 10),
        powVal: power(sql`2`, 3),
        sqrtVal: sqrt(sql`16`),
        today: currentDate(),
        nested: nest<number>(sql`1 + 2`),
        display: coalesce(accounts.nickname, accounts.name),
        tier: caseWhen([{ when: gt(accounts.score, 75), value: "gold" }], "standard"),
        rawJson: pgRowToJson(accounts),
      })
      .from(accounts)
      .where(whereAny(eq(accounts.id, "acc_1"), eq(accounts.id, "acc_2")))
      .orderBy(asc(accounts.id));

    const compiled = toSql(exprQuery);
    assert.ok(compiled.sql.toLowerCase().includes("select"));
    assert.ok(compiled.params.length >= 2);

    const projected = await exprQuery;
    assert.equal(projected.length, 2);
    assert.equal("secret" in projected[0]!, false);
    assert.equal(projected[0]?.trimmedLower, "user1@voidmix.com");
    assert.equal(projected[0]?.sub, "User");
    assert.equal(projected[0]?.ws, "acc_1:User One Updated");
    assert.equal(projected[0]?.concat, "acc_1-User One Updated");
    assert.equal(projected[0]?.castScore, "99");
    assert.equal(projected[0]?.nulled, null);
    assert.equal(Number(projected[0]?.absVal), 42);
    assert.equal(Number(projected[0]?.ceilVal), 3);
    assert.equal(Number(projected[0]?.floorVal), 2);
    assert.equal(Number(projected[0]?.roundVal), 2.6);
    assert.equal(Number(projected[0]?.modVal), 9);
    assert.equal(Number(projected[0]?.powVal), 8);
    assert.equal(Number(projected[0]?.sqrtVal), 4);
    assert.equal(Number(projected[0]?.nested), 3);
    assert.equal(projected[0]?.tier, "gold");
    assert.equal((projected[0]!.rawJson as Record<string, unknown>).id, "acc_1");

    // pgJsonObject + pgJsonAgg + pgJsonbAgg
    await pgBatchInsert(pg.db, projects, [
      { id: "p1", accountId: "acc_1", title: "Alpha" },
      { id: "p2", accountId: "acc_1", title: "Beta" },
    ]);
    const grouped = await pg.db
      .select({
        accountId: projects.accountId,
        items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
        itemsB: pgJsonbAgg(pgJsonObject({ id: projects.id, title: projects.title })),
      })
      .from(projects)
      .groupBy(projects.accountId);
    assert.equal(grouped[0]?.items.length, 2);
    assert.equal(grouped[0]?.itemsB.length, 2);

    // pgUpdateMany with limit + orderBy + returning, and pgDeleteByIds / pgDeleteWhere
    const cappedUpdated = await pgUpdateMany(pg.db, accounts, {
      where: gt(accounts.score, 20),
      set: { nickname: "batch-tagged" },
      orderBy: asc(accounts.id),
      limit: 2,
      idColumn: accounts.id,
      returning: true,
    });
    assert.equal(cappedUpdated.length, 2);
    assert.equal(cappedUpdated[0]?.nickname, "batch-tagged");

    const countUpdated = await pgUpdateMany(pg.db, accounts, {
      where: eq(accounts.nickname, "batch-tagged"),
      set: { nickname: "batch-v2" },
    });
    assert.equal(countUpdated, 2);

    assert.equal(
      await pgDeleteByIds(pg.db, accounts, accounts.id, ["acc_7", "acc_8"], { chunkSize: 1 }),
      2,
    );
    assert.equal(await pgDeleteWhere(pg.db, accounts, eq(accounts.id, "acc_6")), 1);
  } finally {
    await pg.close();
  }
});

test("@voidmix/drizzle/pg repository: withTx, extend, orThrow, updatedAt, softDelete, cursorPaginate, updateMany", async () => {
  const pg = await createTestPg({ ddl: DDL });
  try {
    let clockMs = Date.parse("2026-07-01T10:00:00.000Z");
    const repo = createPgRepository(pg.db, accounts, {
      idColumn: accounts.id,
      createdAtColumn: accounts.createdAt,
      updatedAtColumn: accounts.updatedAt,
      deletedAtColumn: accounts.deletedAt,
      now: () => new Date(clockMs),
    })
      .extend((base) => ({
        findByEmail(email: string) {
          return base.findOne(eq(accounts.email, email));
        },
      }))
      .extend((base) => ({
        async requireByEmail(email: string) {
          const found = await base.findByEmail(email);
          if (!found) throw new Error("missing");
          return found;
        },
      }));

    const initialCreatedMs = clockMs;
    const created = await repo.insert({
      id: "r1",
      email: "r1@voidmix.com",
      name: "Repo One",
      secret: "s1",
      score: 10,
    });
    assert.equal(created.id, "r1");
    assert.equal(created.createdAt.getTime(), initialCreatedMs);
    assert.equal((await repo.requireByEmail("r1@voidmix.com")).id, "r1");

    // Upsert preserves original createdAt while advancing updatedAt
    clockMs += 30_000;
    const upsertedPreservingCreated = await repo.upsert([
      {
        id: "r1",
        email: "r1@voidmix.com",
        name: "Repo One Upserted",
        secret: "s1",
        score: 10,
      },
    ]);
    assert.equal(upsertedPreservingCreated[0]?.createdAt.getTime(), initialCreatedMs);
    assert.equal(upsertedPreservingCreated[0]?.updatedAt.getTime(), clockMs);

    // Automatic updatedAt stamping on updateByIdOrThrow
    clockMs += 60_000;
    const updated = await repo.updateByIdOrThrow("r1", { name: "Repo One v2" });
    assert.equal(updated.name, "Repo One v2");
    assert.equal(updated.updatedAt.getTime(), clockMs);

    // NotFoundError assertions
    await assert.rejects(
      () => repo.findByIdOrThrow("missing", { message: "No such account" }),
      (err: unknown) => isNotFoundError(err) && err.message === "No such account",
    );
    await assert.rejects(
      () => repo.findOneOrThrow(eq(accounts.email, "nope@voidmix.com")),
      isNotFoundError,
    );
    await assert.rejects(() => repo.updateByIdOrThrow("missing", { name: "x" }), isNotFoundError);

    // Transaction binding via withTx() preserving extended domain methods + rollback
    await assert.rejects(async () => {
      await pg.db.transaction(async (tx) => {
        const txRepo = repo.withTx(tx);
        await txRepo.insert({
          id: "r_tx",
          email: "tx@voidmix.com",
          name: "Inside TX",
          secret: "s",
          score: 5,
          createdAt: new Date(clockMs),
          updatedAt: new Date(clockMs),
        });
        // Extended method works inside the same transaction!
        assert.equal((await txRepo.findByEmail("tx@voidmix.com"))?.id, "r_tx");
        throw new Error("force rollback");
      });
    });
    assert.equal(await repo.findById("r_tx"), null);

    // Soft delete, automatic filtering, includeDeleted escape hatch, and restore
    clockMs += 60_000;
    const softDeleted = await repo.softDeleteById("r1");
    assert.ok(softDeleted?.deletedAt);
    assert.equal(await repo.findById("r1"), null);
    assert.equal(await repo.count(), 0);
    assert.equal(await repo.exists(eq(accounts.id, "r1")), false);
    assert.equal((await repo.findById("r1", { includeDeleted: true }))?.id, "r1");
    assert.equal(await repo.count(undefined, { includeDeleted: true }), 1);

    const restored = await repo.restoreById("r1");
    assert.equal(restored?.deletedAt, null);
    assert.equal(await repo.count(), 1);

    // Repo cursorPaginate, updateMany, findByIds, deleteByIds
    await repo.batchInsert([
      {
        id: "r2",
        email: "r2@voidmix.com",
        name: "R2",
        secret: "s",
        score: 20,
        createdAt: new Date(clockMs + 1000),
        updatedAt: new Date(clockMs),
      },
      {
        id: "r3",
        email: "r3@voidmix.com",
        name: "R3",
        secret: "s",
        score: 30,
        createdAt: new Date(clockMs + 2000),
        updatedAt: new Date(clockMs),
      },
    ]);
    const cPage1 = await repo.cursorPaginate({
      orderBy: [{ key: "score", column: accounts.score, direction: "asc" }],
      limit: 2,
    });
    assert.deepEqual(
      cPage1.items.map((r) => r.id),
      ["r1", "r2"],
    );
    assert.equal(cPage1.hasMore, true);

    const cPage2 = await repo.cursorPaginate({
      orderBy: [{ key: "score", column: accounts.score, direction: "asc" }],
      cursor: cPage1.nextCursor,
      limit: 2,
    });
    assert.deepEqual(
      cPage2.items.map((r) => r.id),
      ["r3"],
    );
    assert.equal(cPage2.hasMore, false);

    assert.equal((await repo.findByIds(["r1", "r3"])).length, 2);
    const bulkUpdated = await repo.updateMany({
      where: gt(accounts.score, 15),
      set: { name: "High" },
      returning: true,
    });
    assert.equal(bulkUpdated.length, 2);
    assert.equal(await repo.deleteByIds(["r2", "r3"]), 2);
    assert.equal(await repo.deleteWhere(eq(accounts.id, "r1")), 1);
    assert.equal(await repo.count(), 0);
  } finally {
    await pg.close();
  }
});

test("@voidmix/drizzle/pg safe LIKE/ILIKE filters, increment/decrement, and Drizzle v1 relations passthrough", async () => {
  const relations = defineRelations({ accounts, projects }, (r) => ({
    accounts: {
      projects: r.many.projects({
        from: r.accounts.id,
        to: r.projects.accountId,
      }),
    },
  }));

  const pg = await createTestPg({ ddl: DDL, relations });
  try {
    await pgBatchInsert(pg.db, accounts, [
      { id: "s1", email: "50%_off@voidmix.com", name: "Promo_User", secret: "s", score: 10 },
      { id: "s2", email: "5000_off@voidmix.com", name: "RegularUser", secret: "s", score: 20 },
    ]);
    await pgBatchInsert(pg.db, projects, [
      { id: "pr1", accountId: "s1", title: "Launch" },
      { id: "pr2", accountId: "s1", title: "Scale" },
    ]);

    // Wildcard `%` and `_` are escaped literally
    const exactMatch = await pg.db
      .select()
      .from(accounts)
      .where(pgIContains(accounts.email, "50%_OFF"));
    assert.deepEqual(
      exactMatch.map((r) => r.id),
      ["s1"],
    );
    assert.equal(
      (await pg.db.select().from(accounts).where(pgIStartsWith(accounts.name, "promo_"))).length,
      1,
    );
    assert.equal(
      (await pg.db.select().from(accounts).where(pgIEndsWith(accounts.email, "VOIDMIX.COM")))
        .length,
      2,
    );
    assert.equal(
      (await pg.db.select().from(accounts).where(contains(accounts.name, "Promo_"))).length,
      1,
    );
    assert.equal(
      (await pg.db.select().from(accounts).where(startsWith(accounts.name, "Regular"))).length,
      1,
    );
    assert.equal(
      (await pg.db.select().from(accounts).where(endsWith(accounts.name, "User"))).length,
      2,
    );

    // Atomic increment / decrement
    await pg.db
      .update(accounts)
      .set({ score: increment(accounts.score, 5) })
      .where(eq(accounts.id, "s1"));
    await pg.db
      .update(accounts)
      .set({ score: decrement(accounts.score, 3) })
      .where(eq(accounts.id, "s2"));
    const scores = await pg.db.select().from(accounts).orderBy(asc(accounts.id));
    assert.equal(scores[0]?.score, 15);
    assert.equal(scores[1]?.score, 17);

    // Full Drizzle v1 relational query via relations passthrough
    const withProjects = await pg.db.query.accounts.findFirst({
      where: { id: "s1" },
      with: { projects: true },
    });
    assert.equal(withProjects?.id, "s1");
    assert.equal(withProjects?.projects.length, 2);
  } finally {
    await pg.close();
  }
});

test("@voidmix/drizzle/pg enhancePg, upsertOne, existsById, JSONB operators, and advisory locks", async () => {
  const docs = pgTable("docs", {
    id: text("id").primaryKey(),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull(),
  });

  const pg = await createTestPg({
    ddl: "CREATE TABLE docs (id TEXT PRIMARY KEY, meta JSONB NOT NULL);",
  });
  try {
    const db = enhancePg(pg.db);
    const docsRepo = db.repo(docs, { idColumn: docs.id });

    const created = await docsRepo.upsertOne({
      id: "d1",
      meta: { role: "admin", flags: { beta: true } },
    });
    assert.equal(created.id, "d1");
    assert.equal(await docsRepo.existsById("d1"), true);
    assert.equal(await docsRepo.existsById("d_missing"), false);

    // Update via upsertOne directly returning single row
    const updated = await docsRepo.upsertOne({
      id: "d1",
      meta: { role: "owner", flags: { beta: true }, region: "us" },
    });
    assert.equal(updated.meta.role, "owner");

    await db.batchInsert(docs, [{ id: "d2", meta: { role: "viewer", region: "eu" } }]);
    assert.equal(await db.count(docs), 2);

    // Parameterized JSONB containment & top-level key existence
    const betaDocs = await db.findMany({
      table: docs,
      where: pgJsonbContains(docs.meta, { flags: { beta: true } }),
    });
    assert.deepEqual(
      betaDocs.map((d) => d.id),
      ["d1"],
    );

    const withFlags = await db.findMany({
      table: docs,
      where: pgJsonbHasKey(docs.meta, "flags"),
    });
    assert.deepEqual(
      withFlags.map((d) => d.id),
      ["d1"],
    );

    // Transaction-scoped advisory locks
    const lockedVal = await pgWithAdvisoryLock(pg.db, "cron:daily-sync", async (tx) => {
      const txDb = db.withTx(tx);
      return txDb.count(docs);
    });
    assert.equal(lockedVal, 2);

    const tryRes = await pgTryWithAdvisoryLock(pg.db, "cron:daily-sync", async () => "ran");
    assert.deepEqual(tryRes, { acquired: true, value: "ran" });
  } finally {
    await pg.close();
  }
});
