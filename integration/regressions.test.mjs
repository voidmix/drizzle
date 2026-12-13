import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createDbMonitor, currentTimestamp, whereAll } from "@voidmix/drizzle";
import {
  createMemoryCache,
  createNamespacedCache,
  createBatchLoader,
  createByIdLoader,
  cachedQuery,
  invalidateTags,
} from "@voidmix/drizzle/cache";
import { createQueryDebugger } from "@voidmix/drizzle/debug";
import {
  pgFindForUpdate,
  createPgClient,
  createPgRepository,
  pgJsonbContains,
  pgJsonbSet,
  pgJsonbRemove,
} from "@voidmix/drizzle/pg";
import {
  createSqliteClient,
  enhanceSqlite,
  sqliteJsonObject,
  sqliteJsonAgg,
} from "@voidmix/drizzle/sqlite";
import { createTestPg } from "@voidmix/drizzle/testing/pg";
import { eq, sql } from "drizzle-orm";
import { integer as pgInt, timestamp, pgTable, uuid, jsonb } from "drizzle-orm/pg-core";
import { integer, text, sqliteTable } from "drizzle-orm/sqlite-core";

const items = sqliteTable("items", {
  id: integer().primaryKey(),
  score: integer(),
  deletedAt: text(),
});
function fixture(t, opts = {}) {
  const client = createSqliteClient({ path: ":memory:", ...opts });
  t.after(() => client.close());
  client.raw.exec("create table items(id integer primary key, score integer, deletedAt text)");
  const repo = client.repo(items, { idColumn: items.id, deletedAtColumn: items.deletedAt });
  return { client, repo };
}

test("SQLite – async callback must not silently commit on rejection", async (t) => {
  const { repo } = fixture(t);
  await assert.rejects(async () =>
    repo.inTransaction(async (tx) => {
      tx.insert({ id: 1 });
      await Promise.resolve();
      throw Error("rollback");
    }),
  );
  assert.equal(repo.count(), 0);
});

test("SQLite – omitted deletedAt in upsert should preserve soft deletion", (t) => {
  const { repo } = fixture(t);
  repo.insert({ id: 1, score: 10 });
  repo.softDeleteById(1);
  repo.upsertOne({ id: 1, score: 20 });
  assert.equal(repo.findById(1), null);
});

test("SQLite – upsertOne must return a row for its declared non-null result", (t) => {
  const { repo } = fixture(t);
  repo.insert({ id: 1, score: 10 });
  const result = repo.upsertOne(
    { id: 1, score: 20 },
    { excludeFromUpdate: ["id", "score", "deletedAt"] },
  );
  assert.equal(result?.id, 1);
});

test("SQLite – keyset pagination should pass through NULL groups", (t) => {
  const { repo } = fixture(t);
  repo.batchInsert([{ id: 1 }, { id: 2 }, { id: 3, score: 10 }]);
  const opts = {
    orderBy: [
      { key: "score", column: items.score, direction: "asc" },
      { key: "id", column: items.id, direction: "asc" },
    ],
    limit: 1,
  };
  for (const [direction, expected] of [
    ["asc", [1, 2, 3]],
    ["desc", [3, 1, 2]],
  ]) {
    opts.orderBy[0].direction = direction;
    let cursor = null;
    for (const id of expected) {
      const page = repo.cursorPaginate({ ...opts, cursor });
      assert.equal(page.items[0]?.id, id);
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
  }
});

test("SQLite – batchUpdate bounds statement size and preserves column codecs", (t) => {
  const params = [];
  const { client } = fixture(t, {
    logger: {
      logQuery(q, values) {
        if (/^update /i.test(q)) params.push(values.length);
      },
    },
  });
  client.raw.exec(
    "create table records (record_id text primary key, data text, changed_at integer)",
  );
  const records = sqliteTable("records", {
    recordId: text("record_id").primaryKey(),
    payload: text("data", { mode: "json" }),
    changedAt: integer("changed_at", { mode: "timestamp_ms" }),
  });
  const now = new Date("2026-05-11T12:00:00Z");
  const repo = client.repo(records, {
    idColumn: records.recordId,
    updatedAtColumn: records.changedAt,
    now: () => now,
  });
  const patches = Array.from({ length: 1000 }, (_, i) => ({
    id: "record-" + i,
    set: { payload: { index: i } },
  }));
  repo.batchInsert(patches.map(({ id }) => ({ recordId: id, changedAt: null })));
  const rows = repo.batchUpdate(patches.toReversed());
  assert.equal(rows.length, 1000);
  assert.equal(params.length, 4);
  assert.ok(params.every((count) => count <= 900));
  assert.deepEqual(rows[0], { recordId: "record-999", payload: { index: 999 }, changedAt: now });
  assert.deepEqual(rows.at(-1), { recordId: "record-0", payload: { index: 0 }, changedAt: now });
  params.length = 0;
  const sparse = client.repo(records, { idColumn: records.recordId });
  sparse.batchUpdate(
    patches.map(({ id, set }, i) => ({ id, set: i % 2 ? { changedAt: null } : set })),
  );
  assert.ok(params.length > 1 && params.every((count) => count <= 900));
  params.length = 0;
  repo.batchUpdate(patches.slice(0, 3), { chunkSize: 1 });
  assert.equal(params.length, 3);
});

test("SQLite – offset without limit", (t) => {
  const { repo } = fixture(t);
  repo.batchInsert([{ id: 1 }, { id: 2 }]);
  assert.deepEqual(
    repo.findMany({ offset: 1, orderBy: items.id }).map((x) => x.id),
    [2],
  );
});

test("Node SQLite – foreignKeys false should switch off enforcement", (t) => {
  const { client } = fixture(t, { foreignKeys: false });
  assert.equal(client.raw.prepare("PRAGMA foreign_keys").get().foreign_keys, 0);
});

test("JS guard – missing dynamic filter should never turn into a full-table delete", (t) => {
  const { repo } = fixture(t);
  repo.batchInsert([{ id: 1 }, { id: 2 }]);
  assert.throws(() => repo.deleteWhere(whereAll(false)), /where/);
  assert.throws(() => repo.updateMany({ where: undefined, set: { score: 10 } }), /where/);
  assert.throws(() => repo.deleteWhere(sql.empty()), /where/);
  assert.equal(repo.count(), 2);
});

test("PG – microsecond timestamps must not repeat a row when paginating", async (t) => {
  const pg = await createTestPg({
    ddl: "create table tt (id integer primary key, ts timestamp); insert into tt values (1,'2026-01-01 00:00:00.123456'), (2,'2026-01-01 00:00:00.123789'),(3,null),(4,null);",
  });
  t.after(() => pg.close());
  const tab = pgTable("tt", { id: pgInt().primaryKey(), ts: timestamp() });
  const repo = createPgRepository(pg.db, tab, { idColumn: tab.id });
  const opts = {
    orderBy: [
      { key: "ts", column: tab.ts, direction: "asc" },
      { key: "id", column: tab.id, direction: "asc" },
    ],
    limit: 1,
  };
  for (const [direction, expected] of [
    ["asc", [1, 2, 3, 4]],
    ["desc", [3, 4, 2, 1]],
  ]) {
    opts.orderBy[0].direction = direction;
    let cursor = null;
    for (const id of expected) {
      const page = await repo.cursorPaginate({ ...opts, cursor });
      assert.equal(page.items[0]?.id, id);
      assert.deepEqual(Object.keys(page.items[0]), ["id", "ts"]);
      if (id <= 2) assert.ok(page.items[0].ts instanceof Date);
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
  }
});

test("cache – clearing namespace A should leave B intact", async () => {
  const store = createMemoryCache();
  const a = createNamespacedCache(store, "a"),
    b = createNamespacedCache(store, "b");
  await b.set("item", 123);
  await a.set("item", 42);
  await a.clear();
  assert.equal(await a.get("item"), undefined);
  assert.equal(await b.get("item"), 123);
});

test("loader – distinct object keys must not share a value", async () => {
  const loader = createBatchLoader({ batchLoadFn: (keys) => keys.map((key) => key.id) });
  assert.deepEqual(await loader.loadMany([{ id: 1 }, { id: 2 }]), [1, 2]);
  const byId = createByIdLoader(async (keys) => keys.map((key) => ({ id: { ...key } })), "id", {
    cacheKeyFn: (key) => String(key.id),
  });
  const first = byId.load({ id: 1 });
  assert.equal(first, byId.load({ id: 1 }));
  assert.deepEqual(await first, { id: { id: 1 } });
});

test("cache – invalidation should detach pending reads and prevent stale writes", async () => {
  const store = createMemoryCache();
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const opts = { key: "item", tags: ["items"] };
  const old = cachedQuery(store, opts, () => {
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  await invalidateTags(store, opts.tags);
  const fresh = cachedQuery(store, opts, () => "new");
  gate.resolve("old");
  await old;
  assert.deepEqual([await fresh, store.get(opts.key)], ["new", "new"]);
});

const run = (bin, ...args) => execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"] });

// Disposable PostgreSQL on a private Unix socket only. No TCP listener.
test("PG – default migration lock must work with maxConnections=1", async (t) => {
  if (
    process.platform === "win32" ||
    process.getuid?.() === 0 ||
    ["initdb", "pg_ctl"].some((cmd) => spawnSync(cmd, ["--version"]).status !== 0)
  ) {
    return t.skip("Requires local initdb and pg_ctl as a non-root user on Unix");
  }
  const dir = mkdtempSync("/tmp/voidmix-pg-review-");
  const data = join(dir, "data");
  let active = false;
  try {
    run("initdb", "-U", "review", "-D", data, "--locale=C", "-E", "UTF8", "-A", "trust");
    run(
      "pg_ctl",
      "-D",
      data,
      "-l",
      join(dir, "log"),
      "-o",
      "-c listen_addresses='' -k " + dir + " -p 59233",
      "-w",
      "start",
    );
    active = true;
    const folder = join(dir, "migrations"),
      migration = join(folder, "20260101000000_init");
    mkdirSync(migration, { recursive: true });
    writeFileSync(join(migration, "migration.sql"), "create table demo(id int primary key);");
    const connection = {
      url: "postgres://review@localhost:59233/postgres",
      maxConnections: 1,
      postgresOptions: { host: dir, path: join(dir, ".s.PGSQL.59233"), onnotice: () => {} },
    };
    const client = createPgClient(connection);
    const other = createPgClient(connection);
    let timer;
    try {
      await client.healthCheck();
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Migration timed out. Pool " + JSON.stringify(client.sql.stats))),
          5000,
        );
      });
      const [result, concurrent] = await Promise.race([
        Promise.all([client.migrate(folder), other.migrate(folder)]),
        deadline,
      ]);
      assert.equal(concurrent.lockKey, result.lockKey);
      const history =
        await client.sql`select count(*)::int as total from drizzle.__drizzle_migrations`;
      assert.equal(history[0].total, 1);
      const broken = join(folder, "20260102000000_invalid");
      mkdirSync(broken);
      writeFileSync(join(broken, "migration.sql"), "select * from nonexistent_table;");
      await assert.rejects(client.migrate(folder));
      writeFileSync(join(broken, "migration.sql"), "alter table demo add column score int;");
      await Promise.race([other.migrate(folder), deadline]);
      assert.equal(result.ok, true);
      assert.ok(result.lockKey);
      let attempts = 0;
      await assert.rejects(
        client.transaction(async () => {
          attempts++;
          throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        }),
        /timeout/,
      );
      assert.equal(attempts, 1);
      const committed = [];
      const retries = [];
      let conflicts = 0;
      await client.transaction(
        async (tx, ctx) => {
          const attempt = conflicts;
          ctx.afterCommit(() => committed.push(attempt));
          const [settings] = await tx.execute(
            sql`select current_setting('transaction_isolation') as level,current_setting('lock_timeout') as wait`,
          );
          assert.equal(settings.level, "serializable");
          assert.equal(settings.wait, "50ms");
          if (++conflicts === 1) throw Object.assign(new Error("retry"), { code: "40001" });
        },
        {
          baseDelayMs: 1,
          lockTimeoutMs: 50,
          statementTimeoutMs: 1000,
          isolationLevel: "serializable",
          onRetry: ({ attempt }) => retries.push(attempt),
        },
      );
      assert.equal(conflicts, 2);
      assert.deepEqual(retries, [1]);
      assert.deepEqual(committed, [1]);
      let runs = 0;
      await assert.rejects(
        client.transaction(
          async (tx, ctx) => {
            runs++;
            ctx.afterCommit(() => {
              throw Error("observer");
            });
          },
          { shouldRetry: () => true },
        ),
        /committed/,
      );
      assert.equal(runs, 1);
      const records = pgTable("batch_records", {
        recordId: uuid("record_id").primaryKey(),
        details: jsonb("payload"),
        changedAt: timestamp("changed_at"),
      });
      await client.sql`create table batch_records(record_id uuid primary key, payload jsonb, changed_at timestamp)`;
      const a = "aaaa0000-0000-0000-0000-000000000000";
      const b = "bbbb0000-0000-0000-0000-000000000000";
      const stamp = new Date("2026-05-11T12:00:00Z");
      const recordsRepo = client.repo(records, {
        idColumn: records.recordId,
        updatedAtColumn: records.changedAt,
        now: () => stamp,
      });
      await recordsRepo.batchInsert([{ recordId: a }, { recordId: b }]);
      await client.transaction(async (tx) => {
        const rows = await recordsRepo.withTx(tx).batchUpdate([
          { id: b.toUpperCase(), set: { details: { values: [1, true, null] }, changedAt: null } },
          { id: a, set: { details: null } },
        ]);
        assert.deepEqual(rows, [
          { recordId: b, details: { values: [1, true, null] }, changedAt: null },
          { recordId: a, details: null, changedAt: stamp },
        ]);
      });
      const demo = pgTable("demo", { id: pgInt().primaryKey(), score: pgInt() });
      await t.test(
        "debug times PostgreSQL queries through transactions and savepoints",
        async () => {
          const events = [];
          const traced = createPgClient({
            ...connection,
            maxConnections: 2,
            debug: createQueryDebugger({
              logAll: true,
              slowThresholdMs: 10,
              logger: (event) => events.push(event),
            }),
          });
          try {
            await traced.sql`select 1`;
            assert.deepEqual(events, []);
            await traced.transaction(async (tx) => {
              const repo = traced.repo(demo, { idColumn: demo.id }).withTx(tx);
              assert.deepEqual(await repo.insert({ id: 17, score: 9 }), { id: 17, score: 9 });
              await tx.transaction(async (nested) => {
                const rows = await nested.execute(sql`select ${"private value"}::text as value`);
                assert.equal(rows[0].value, "private value");
              });
            });
            assert.equal(events.length, 2);
            assert.match(events[0].sql, /INSERT INTO/);
            assert.match(events[1].sql, /\$1/);
            await Promise.all([
              traced.db.execute(sql`select pg_sleep(0.025)`),
              traced.db.execute(sql`select 42`),
            ]);
            assert.equal(events.length, 4);
            const sleep = events.find((e) => /pg_sleep/i.test(e.sql));
            assert.ok(sleep.slow && sleep.durationMs >= 20);
            await assert.rejects(traced.db.execute(sql`select 1 / 0`));
            assert.equal(events.length, 5);
            assert.equal(events[4].status, "error");
            assert.ok(events.every((event) => event.dialect === "postgresql"));
            assert.doesNotMatch(JSON.stringify(events), /private value|division by zero/);
          } finally {
            await traced.close(0);
            await client.sql`delete from demo where id=17`;
          }
        },
      );
      const parallel = await Promise.all(
        [client, other].map((c) =>
          c.repo(demo, { idColumn: demo.id }).findOrCreate({ id: 88 }, { score: 1 }),
        ),
      );
      assert.equal(parallel.filter((x) => x.created).length, 1);
      await client.sql`delete from demo where id=88`;
      const observed = client.repo(demo, {
        idColumn: demo.id,
        hooks: {
          afterInsert(row, ctx) {
            ctx.afterCommit(() => committed.push(row.id));
          },
        },
      });
      await client.transaction(async (tx) => {
        await observed.withTx(tx).insert({ id: 2, score: 0 });
        assert.deepEqual(committed, [1]);
      });
      assert.deepEqual(committed, [1, 2]);
      await client.transaction(async (tx) => {
        assert.equal((await pgFindForUpdate(tx, { table: demo, limit: 1 }))[0].id, 2);
        await other.transaction(async (tx2) => {
          assert.deepEqual(await pgFindForUpdate(tx2, { table: demo, skipLocked: true }), []);
        });
        const set = pgJsonbSet(sql`'{}'::jsonb`, ["a,b"], { key: 1 });
        const jsonRows = await tx.execute(
          sql`select ${set} as added,${pgJsonbRemove(set, ["a,b"])} as removed`,
        );
        assert.deepEqual(jsonRows[0].added, { "a,b": { key: 1 } });
        assert.deepEqual(jsonRows[0].removed, {});
        const [contains] = await tx.execute(
          sql`select ${pgJsonbContains(set, { "a,b": { key: 1 } })} as matches`,
        );
        assert.equal(contains.matches, true);
      });
    } finally {
      clearTimeout(timer);
      await Promise.all([client.close(0), other.close(0)]);
    }
  } finally {
    if (active) run("pg_ctl", "-D", data, "-m", "immediate", "-w", "stop");
    rmSync(dir, { recursive: true });
  }
});

test("SQLite – savepoint rollback, rejected thenables and failed BEGIN leave the client usable", (t) => {
  const { client, repo } = fixture(t);
  client.raw.exec("BEGIN");
  assert.throws(() => client.transaction(() => 1), /transaction/);
  client.raw.exec("ROLLBACK");
  client.transaction(() => {
    repo.insert({ id: 1 });
    assert.throws(
      () =>
        repo.inTransaction((inner) => {
          inner.insert({ id: 2 });
          return Promise.reject(new Error("aborted"));
        }),
      /synchronous/,
    );
    assert.throws(
      () => enhanceSqlite(client).inTransaction(async () => repo.insert({ id: 3 })),
      /synchronous/,
    );
    assert.equal(repo.count(), 1);
  });
  assert.equal(repo.count(), 1);
  assert.doesNotThrow(() => client.raw.exec("BEGIN; ROLLBACK;"));
});

test("SQLite – expression decoding and a capped update use a single statement each", (t) => {
  const queries = [];
  const { client, repo } = fixture(t, {
    logger: {
      logQuery(query) {
        queries.push(query);
      },
    },
  });
  const flags = sqliteTable("items", { active: integer("score", { mode: "boolean" }) });
  repo.batchInsert([{ id: 1, score: 1 }, { id: 2, score: 0 }, { id: 3 }]);
  queries.length = 0;
  const [row] = client.db
    .select({
      ts: currentTimestamp(),
      list: sqliteJsonAgg(flags.active),
      nested: sqliteJsonAgg(sqliteJsonObject({ active: flags.active })),
    })
    .from(flags)
    .all();
  assert.ok(row.ts instanceof Date && Number.isFinite(row.ts.getTime()));
  assert.deepEqual(row.list, [true, false, null]);
  assert.deepEqual(row.nested, [{ active: true }, { active: false }, { active: null }]);
  assert.equal(repo.updateMany({ set: { score: 8 }, where: eq(items.score, 1), limit: 1 }), 1);
  assert.equal(queries.length, 2);
  assert.match(queries[1], / in \(select /i);
});

test("PG – protect writes and preserve lifecycle fields with composite conflict targets", async (t) => {
  const pg = await createTestPg({
    ddl: "create table lifecycle(id int primary key, a int not null,b int not null, deleted timestamp, unique(a,b))",
  });
  t.after(() => pg.close());
  const tab = pgTable("lifecycle", {
    id: pgInt().primaryKey(),
    a: pgInt().notNull(),
    b: pgInt().notNull(),
    deleted: timestamp(),
  });
  const repo = createPgRepository(pg.db, tab, { idColumn: tab.id, deletedAtColumn: tab.deleted });
  await repo.insert({ id: 1, a: 1, b: 2 });
  await assert.rejects(repo.deleteWhere(undefined), /where/);
  await assert.rejects(async () => repo.updateMany({ where: undefined, set: { a: 3 } }), /where/);
  await repo.softDeleteById(1);
  await repo.upsertOne({ id: 1, a: 1, b: 2 });
  assert.equal(await repo.findById(1), null);
  const existing = await repo.upsertOne(
    { id: 2, a: 1, b: 2 },
    { target: [tab.a, tab.b], excludeFromUpdate: ["a", "b"] },
  );
  assert.equal(existing.id, 1);
  assert.ok(existing.deleted instanceof Date);
});

test("cache – invalidation fences an asynchronous store write, including namespaced reads", async () => {
  const base = createMemoryCache();
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const asyncStore = {
    ...base,
    async set(...args) {
      started.resolve();
      await gate.promise;
      base.set(...args);
    },
  };
  const scope = createNamespacedCache(asyncStore, "org");
  const opts = { key: "k", tags: ["t"], dedupeInFlight: false };
  const old = cachedQuery(scope, opts, () => "old");
  await started.promise;
  const invalidated = invalidateTags(scope, ["t"]);
  gate.resolve();
  await Promise.all([old, invalidated]);
  assert.equal(await scope.get("k"), undefined);
  const next = cachedQuery(scope, opts, () => "new");
  await scope.clear();
  assert.equal(await next, "new");
  assert.equal(await scope.get("k"), undefined);
});

test("loader – concurrency limit spans multiple batches without changing order", async () => {
  let active = 0,
    peak = 0;
  const loader = createBatchLoader({
    maxBatchSize: 1,
    maxConcurrentBatches: 2,
    async batchLoadFn(keys) {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return keys;
    },
  });
  const first = loader.loadMany([1, 2, 3]);
  await Promise.resolve();
  const second = loader.loadMany([4, 5]);
  assert.deepEqual(await Promise.all([first, second]), [
    [1, 2, 3],
    [4, 5],
  ]);
  assert.equal(peak, 2);
});

test("SQLite savepoints isolate afterCommit callbacks and observers", (t) => {
  const { client } = fixture(t);
  const seen = [];
  const repo = client.repo(items, {
    idColumn: items.id,
    hooks: {
      beforeInsert: (row) => ({ ...row, score: 2 }),
      afterInsert(row, ctx) {
        ctx.afterCommit(() => seen.push(row.id));
      },
    },
  });
  client.transaction((ctx) => {
    ctx.afterCommit(() => seen.push(0));
    assert.equal(repo.insert({ id: 1 }).score, 2);
    assert.throws(
      () =>
        client.transaction(() => {
          repo.insert({ id: 2 });
          throw Error("undo");
        }),
      /undo/,
    );
    client.transaction(() => repo.insert({ id: 3 }));
    assert.deepEqual(seen, []);
  });
  assert.deepEqual(seen, [0, 1, 3]);
  assert.throws(
    () =>
      client.transaction((ctx) => {
        ctx.afterCommit(() => {
          throw Error("post");
        });
        repo.insert({ id: 4 });
      }),
    /committed/,
  );
  assert.equal(repo.count(), 3);
  assert.deepEqual(seen, [0, 1, 3, 4]);
});

test("explicit operation timing and SQLite maintenance", async (t) => {
  const { client } = fixture(t);
  const seen = [];
  const monitor = createDbMonitor({
    slowThresholdMs: 0,
    onSlowOperation: (e) => seen.push(e),
    onOperation() {
      throw Error("metrics offline");
    },
  });
  const stats = monitor.measure("stats", () => client.stats());
  assert.ok(stats.pageCount > 0 && stats.bytes > 0);
  client.optimize();
  client.vacuum();
  assert.equal(client.checkpoint().busy, 0);
  assert.throws(() => client.checkpoint("bad"), /mode/);
  assert.equal(await monitor.measure("async", async () => 2), 2);
  await assert.rejects(
    monitor.measure("failure", async () => {
      throw Error("db");
    }),
    /db/,
  );
  assert.deepEqual(
    seen.map((e) => e.status),
    ["ok", "ok", "error"],
  );
  assert.equal(seen[2].code, "UNKNOWN");
});
