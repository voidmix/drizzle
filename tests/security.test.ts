import assert from "node:assert/strict";
import test from "node:test";
import { asc, eq } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { integer as sqInt, sqliteTable, text as sqText } from "drizzle-orm/sqlite-core";
import {
  buildKeysetCursor,
  chunkArray,
  computeSafeBatchSize,
  extractAffectedRowCount,
  isRetryableDbError,
  normalizeDbError,
  resolveOrderBy,
  toSql,
} from "../src/index.js";
import { createPgRepository, pgCast, pgJsonObject } from "../src/pg/query.js";
import { createSqliteClient } from "../src/sqlite/client.js";
import {
  type SyncResult,
  createSqliteRepository,
  sqliteCast,
  sqliteJsonObject,
} from "../src/sqlite/query.js";
import { createTestPg } from "../src/testing/pg.js";
import { createTestSqlite } from "../src/testing/sqlite.js";

const pgItems = pgTable("items", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  score: integer("score").notNull().default(0),
});

const sqItems = sqliteTable("items", {
  id: sqText("id").primaryKey(),
  name: sqText("name").notNull(),
  score: sqInt("score").notNull().default(0),
});

test("pgCast / sqliteCast strictly reject SQL injection fragments while allowing valid SQL types", () => {
  const validTypes = [
    "text",
    "integer",
    "varchar(255)",
    "numeric(10, 2)",
    "double precision",
    "timestamp without time zone",
    "text[]",
    "integer[][]",
    "public.custom_enum",
  ];
  for (const t of validTypes) {
    assert.ok(pgCast(pgItems.id, t));
    assert.ok(sqliteCast(sqItems.id, t));
  }

  const maliciousTypes = [
    "",
    "   ",
    "text) OR (true",
    "text) FROM items WHERE (true",
    "text; DROP TABLE items;--",
    "text UNION SELECT 1",
    "varchar(1+1)",
    "numeric(10, 2, 3)",
    "text' OR '1'='1",
    "select",
    "drop table",
  ];
  for (const bad of maliciousTypes) {
    assert.throws(() => pgCast(pgItems.id, bad), `Expected pgCast to reject: ${bad}`);
    assert.throws(() => sqliteCast(sqItems.id, bad), `Expected sqliteCast to reject: ${bad}`);
  }
});

test("pgJsonObject and sqliteJsonObject bind object keys as parameters (zero sql.raw injection)", async () => {
  const evilKey = "a' || (SELECT 1) || '; DROP TABLE items;--";

  const pg = await createTestPg({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    await pg.db.insert(pgItems).values({ id: "i1", name: "Safe", score: 1 });
    const q = pg.db
      .select({ obj: pgJsonObject({ [evilKey]: pgItems.name }) })
      .from(pgItems)
      .where(eq(pgItems.id, "i1"));

    const compiled = toSql(q);
    assert.equal(compiled.sql.includes("DROP TABLE"), false);
    assert.equal(compiled.params.includes(evilKey), true);

    const rows = await q;
    assert.equal((rows[0]!.obj as Record<string, unknown>)[evilKey], "Safe");
  } finally {
    await pg.close();
  }

  const sq = createTestSqlite({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    sq.db.insert(sqItems).values({ id: "i1", name: "Safe", score: 1 }).run();
    const q = sq.db
      .select({ obj: sqliteJsonObject({ [evilKey]: sqItems.name }) })
      .from(sqItems)
      .where(eq(sqItems.id, "i1"));

    const compiled = toSql(q);
    assert.equal(compiled.sql.includes("DROP TABLE"), false);
    assert.equal(compiled.params.includes(evilKey), true);

    const rows = q.all();
    assert.equal(rows[0]!.obj[evilKey], "Safe");
  } finally {
    sq.close();
  }
});

test("createSqliteClient rejects injected PRAGMA synchronous or invalid busyTimeoutMs", () => {
  assert.throws(() =>
    createSqliteClient({
      path: ":memory:",
      synchronous: "NORMAL; DROP TABLE items;--" as never,
    }),
  );
  assert.throws(() => createSqliteClient({ path: ":memory:", busyTimeoutMs: Number.NaN }));
  assert.throws(() => createSqliteClient({ path: ":memory:", busyTimeoutMs: -5 }));
  assert.throws(() =>
    createSqliteClient({ path: ":memory:", busyTimeoutMs: Number.POSITIVE_INFINITY }),
  );
  assert.throws(() => createSqliteClient({ path: ":memory:", cacheSizeKb: 0 }));
  assert.throws(() => createSqliteClient({ path: ":memory:", cacheSizeKb: Number.NaN }));
});

test("performance optimizations: extractAffectedRowCount, upsert returning:false, single-chunk fast path, and SQLite PRAGMAs", async () => {
  // Driver-native affected row count extraction (including postgres.js RowList array subclass)
  const pgJsRowList = Object.assign([], { count: 42 });
  assert.equal(extractAffectedRowCount(pgJsRowList), 42);
  assert.equal(extractAffectedRowCount({ affectedRows: 7, rowCount: 7 }), 7);
  assert.equal(extractAffectedRowCount({ changes: 9n }), 9);
  assert.equal(extractAffectedRowCount(null), 0);

  // SQLite tempStoreMemory & cacheSizeKb PRAGMAs
  const tunedSq = createSqliteClient({
    path: ":memory:",
    tempStoreMemory: true,
    cacheSizeKb: 16000,
  });
  try {
    const tempStore = tunedSq.raw.prepare("PRAGMA temp_store;").get() as { temp_store: number };
    const cacheSize = tunedSq.raw.prepare("PRAGMA cache_size;").get() as { cache_size: number };
    assert.equal(tempStore.temp_store, 2); // 2 = MEMORY
    assert.equal(cacheSize.cache_size, -16000);

    tunedSq.raw.exec(
      "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
    );

    // Single-chunk batchInsert skips transaction overhead; multi-chunk uses transaction
    let txCalls = 0;
    const spiedClient = {
      db: tunedSq.db,
      transaction<T>(fn: () => SyncResult<T>): T {
        txCalls += 1;
        return tunedSq.transaction(fn);
      },
    };
    const sqRepo = createSqliteRepository(spiedClient, sqItems, { idColumn: sqItems.id });
    sqRepo.batchInsert([
      { id: "a1", name: "A1", score: 1 },
      { id: "a2", name: "A2", score: 2 },
    ]);
    assert.equal(txCalls, 0);

    sqRepo.batchInsert(
      [
        { id: "a3", name: "A3", score: 3 },
        { id: "a4", name: "A4", score: 4 },
      ],
      { chunkSize: 1 },
    );
    assert.equal(txCalls, 1);

    // returning: false returns affected count directly without row materialization
    const sqAffected = sqRepo.upsert(
      [
        { id: "a1", name: "A1_v2", score: 10 },
        { id: "a5", name: "A5", score: 5 },
      ],
      { returning: false },
    );
    assert.equal(sqAffected, 2);
  } finally {
    tunedSq.close();
  }

  // PG upsert returning: false returns numeric affected count
  const pg = await createTestPg({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    const pgRepo = createPgRepository(pg.db, pgItems, { idColumn: pgItems.id });
    const count = await pgRepo.upsert(
      [
        { id: "p1", name: "P1", score: 1 },
        { id: "p2", name: "P2", score: 2 },
      ],
      { returning: false },
    );
    assert.equal(count, 2);
  } finally {
    await pg.close();
  }
});

test("resolveOrderBy enforces strict column whitelisting and blocks dynamic ORDER BY injection", async () => {
  const allowed = {
    id: pgItems.id,
    name: pgItems.name,
    score: pgItems.score,
  };

  // Safe parsing of shorthands and structured objects
  const valid = resolveOrderBy(allowed, ["-score", "name:asc", { field: "id", direction: "desc" }]);
  assert.equal(valid.length, 3);

  // Untrusted injection attempts & prototype keys are ignored and fall back safely
  const fallback = asc(pgItems.id);
  const safeFallback = resolveOrderBy(
    allowed,
    ["id; DROP TABLE items", "__proto__", "constructor", "toString"],
    { fallback },
  );
  assert.deepEqual(safeFallback, [fallback]);

  // Strict mode throws on disallowed sort fields
  assert.throws(() => resolveOrderBy(allowed, "id; DROP TABLE items", { strict: true }));

  // Execute resolved sort against real PostgreSQL
  const pg = await createTestPg({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    await pg.db.insert(pgItems).values([
      { id: "a", name: "Alpha", score: 10 },
      { id: "b", name: "Beta", score: 30 },
      { id: "c", name: "Gamma", score: 20 },
    ]);
    const order = resolveOrderBy(allowed, ["-score", "evil_col"]);
    const sorted = await pg.db
      .select()
      .from(pgItems)
      .orderBy(...order);
    assert.deepEqual(
      sorted.map((r) => r.id),
      ["b", "c", "a"],
    );
  } finally {
    await pg.close();
  }
});

test("buildKeysetCursor ignores inherited Object.prototype keys, and chunkArray guards against NaN/Infinity", () => {
  const cursor = buildKeysetCursor([{ key: "toString", column: pgItems.id, direction: "asc" }], {});
  assert.equal(cursor.where, undefined);

  assert.deepEqual(chunkArray([1, 2], Number.NaN), [[1], [2]]);
  assert.deepEqual(chunkArray([1, 2], Number.POSITIVE_INFINITY), [[1], [2]]);
  assert.equal(computeSafeBatchSize(Number.NaN, 900), 900);
  assert.equal(computeSafeBatchSize(10, Number.NaN), 1);
});

test("normalizeDbError classifies cloud PG transient codes and guards prototype keys", () => {
  assert.equal(normalizeDbError({ code: "toString", message: "weird" }).code, "UNKNOWN");
  assert.equal(isRetryableDbError({ code: "53300", message: "too many connections" }), true);
  assert.equal(isRetryableDbError({ code: "57P03", message: "cannot connect now" }), true);
  assert.equal(isRetryableDbError({ code: "ECONNRESET", message: "reset" }), true);
});

test("repositories handle empty patch safely and findMany does not truncate without limit", async () => {
  const pg = await createTestPg({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    const repo = createPgRepository(pg.db, pgItems, { idColumn: pgItems.id });
    const rows = Array.from({ length: 65 }, (_, i) => ({
      id: `item_${i + 1}`,
      name: `Item ${i + 1}`,
      score: i + 1,
    }));
    await repo.batchInsert(rows);

    // findMany without limit returns all 65 rows (no silent 50-row truncation)
    const all = await repo.findMany();
    assert.equal(all.length, 65);

    // Empty patch is a safe no-op (does not crash with "No values to set")
    const unchanged = await repo.updateById("item_1", {});
    assert.equal(unchanged?.id, "item_1");
    assert.equal(await repo.updateMany({ where: eq(pgItems.id, "item_1"), set: {} }), 0);
  } finally {
    await pg.close();
  }

  const sq = createTestSqlite({
    ddl: "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0);",
  });
  try {
    const repo = createSqliteRepository(sq, sqItems, { idColumn: sqItems.id });
    const rows = Array.from({ length: 65 }, (_, i) => ({
      id: `item_${i + 1}`,
      name: `Item ${i + 1}`,
      score: i + 1,
    }));
    repo.batchInsert(rows);
    assert.equal(repo.findMany().length, 65);
    assert.equal(repo.updateById("item_1", {})?.id, "item_1");
    assert.equal(repo.updateMany({ where: eq(sqItems.id, "item_1"), set: {} }), 0);
  } finally {
    sq.close();
  }
});

test("resolveOrderBy ignores malformed request fields or reports a validation error in strict mode", () => {
  const allowed = { id: pgItems.id };
  for (const invalid of [null, 42, {}, { field: 123 }, { field: "id", direction: "sideways" }]) {
    const input = [invalid] as never;
    assert.equal(resolveOrderBy(allowed, input).length, 0);
    assert.throws(() => resolveOrderBy(allowed, input, { strict: true }), /Invalid sort/);
  }
});
