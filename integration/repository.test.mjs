import assert from "node:assert/strict";
import test from "node:test";
import { count, eq, gt } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";
import * as sq from "drizzle-orm/sqlite-core";
import { definePruner } from "../dist/index.js";
import { enhancePg, createPgRepository, createPgPivot } from "../dist/pg/query.js";
import { enhanceSqlite, createSqlitePivot } from "../dist/sqlite/query.js";
import { assertRowCount, defineSeeder, defineFactory, createTestPg } from "../dist/testing/pg.js";
import { createTestSqlite } from "../dist/testing/sqlite.js";

for (const isPg of [false, true]) {
  const { integer, text } = isPg ? pg : sq;
  const table = isPg ? pg.pgTable : sq.sqliteTable;
  const users = table("people", {
    id: integer().primaryKey(),
    org: integer().notNull(),
    email: text().unique().notNull(),
    note: text().default("new"),
    version: integer().notNull().default(1),
    deleted: text(),
  });
  const ddl =
    "create table people(id integer primary key, org integer not null, email text unique not null, note text default 'new', version integer not null default 1, deleted text)";
  const opts = { idColumn: users.id, deletedAtColumn: users.deleted, now: () => "2026-01-01" };
  const seed = [
    { id: 1, org: 1, email: "a" },
    { id: 2, org: 2, email: "b" },
    { id: 3, org: 1, email: "c" },
  ];
  function contract(label, fn, logger) {
    test((isPg ? "PG " : "SQLite ") + label, async (t) => {
      const client = await (isPg ? createTestPg : createTestSqlite)({ ddl, logger });
      t.after(() => client.close());
      const make = (extra = {}) =>
        isPg
          ? createPgRepository(client.db, users, { ...opts, ...extra })
          : client.repo(users, { ...opts, ...extra });
      const repo = make();
      await repo.batchInsert(seed);
      await fn(repo, make, client);
    });
  }
  contract("immutable views, extensions and scoped writes", async (repo, make, client) => {
    const r = repo.extend((base) => ({
      org: (id) => base.scope(eq(users.org, id)),
      positive: () => base.scope(gt(users.id, 0)),
    }));
    const scoped = r.org(1).positive();
    assert.equal(await scoped.count(), 2);
    assert.equal(await repo.count(), 3);
    assert.equal(await scoped.value(users.email, eq(users.id, 2)), null);
    assert.deepEqual((await scoped.pluck(users.email)).sort(), ["a", "c"]);
    assert.equal((await scoped.sole(eq(users.id, 1))).id, 1);
    await assert.rejects(async () => scoped.sole(), RangeError);
    await assert.rejects(async () => scoped.findByIdsOrThrow([1, 2]));
    await assert.rejects(async () => scoped.insert(seed[0]), /filtered/);
    await assert.rejects(async () => scoped.deleteWhere(undefined), /where/);
    assert.equal(await scoped.deleteById(2), false);
    assert.equal(await scoped.softDeleteWhere(gt(users.id, 0)), 2);
    assert.equal(await scoped.onlyDeleted().count(), 2);
    assert.equal(await scoped.withDeleted().count(), 2);
    assert.equal(await scoped.count(), 0);
    assert.equal(await scoped.onlyDeleted().restoreWhere(gt(users.id, 0)), 2);
    assert.equal(await scoped.updateMany({ where: gt(users.id, 0), set: { note: "same" } }), 2);
    const rollback = async () =>
      client.db.transaction(async (tx) => {
        assert.equal(await scoped.withTx(tx).positive().deleteByIds([1, 2, 3]), 2);
        throw Error("undo");
      });
    if (isPg) await assert.rejects(rollback, /undo/);
    else
      assert.throws(
        () =>
          scoped.inTransaction((tx) => {
            assert.equal(tx.positive().deleteByIds([1, 2, 3]), 2);
            throw Error("undo");
          }),
        /undo/,
      );
    assert.equal(await repo.count(), 3);
    await assert.rejects(
      async () =>
        repo.cursorPaginate({ orderBy: [{ key: "wrong", column: users.email, direction: "asc" }] }),
      /cursor key/,
    );
    assert.throws(
      () => make({ idColumn: table("other", { id: integer() }).id }),
      /does not belong/,
    );
  });

  const updates = [];
  contract(
    "batchUpdate combines mixed patches, checks versions and restores input order",
    async (repo, make) => {
      const versioned = make({ versionColumn: users.version });
      const batch = [
        { id: 3, set: { note: null }, expectedVersion: 1 },
        { id: 1, set: { org: 5, note: undefined } },
        { id: 2, set: { note: "'quoted' ? $1", org: 8 }, expectedVersion: 1 },
      ];
      updates.length = 0;
      const rows = await versioned.batchUpdate(batch);
      assert.deepEqual(
        rows.map(({ id, org, note, version }) => [id, org, note, version]),
        [
          [3, 1, null, 2],
          [1, 5, "new", 2],
          [2, 8, "'quoted' ? $1", 2],
        ],
      );
      assert.equal(updates.length, 1);
      assert.match(updates[0], /from \(values/i);
      assert.doesNotMatch(updates[0], /quoted/);
      updates.length = 0;
      const repeated = await versioned.batchUpdate([
        { id: 1, set: { note: "one" }, expectedVersion: 2 },
        { id: 3, set: { note: "two" } },
        { id: 1, set: { note: "three" }, expectedVersion: 3 },
        { id: 2, set: { note: "four" } },
      ]);
      assert.equal(updates.length, 2);
      assert.deepEqual(
        repeated.map((row) => [row.id, row.note, row.version]),
        [
          [1, "one", 3],
          [3, "two", 3],
          [1, "three", 4],
          [2, "four", 3],
        ],
      );
      await assert.rejects(
        async () =>
          versioned.batchUpdate(
            [
              { id: 1, set: { note: "undo" } },
              { id: 2, set: { org: 3 } },
              { id: 3, set: { note: "undo" }, expectedVersion: 2 },
              { id: 1, set: { note: "undo" } },
            ],
            { chunkSize: 2 },
          ),
        { code: "OPTIMISTIC_LOCK" },
      );
      assert.deepEqual(await repo.findById(1), repeated[2]);
      assert.deepEqual(await repo.findById(2), repeated[3]);
      await assert.rejects(async () => repo.batchUpdate(batch), /expectedVersion requires/);
      await assert.rejects(
        async () =>
          versioned.batchUpdate([
            { id: 1, set: { version: 5 } },
            { id: 2, set: { org: 3 } },
          ]),
        /writable/,
      );
      await assert.rejects(async () => repo.batchUpdate(batch, { chunkSize: 0 }), /chunkSize/);
      assert.deepEqual(await repo.batchUpdate([]), []);
      updates.length = 0;
      const mixed = [
        { id: 1, set: { note: null } },
        { id: 2, set: { org: 8 } },
      ];
      await repo.batchUpdate(mixed);
      const reversed = await repo.batchUpdate(mixed.toReversed());
      assert.equal(updates.length, 2);
      assert.equal(updates[0], updates[1]);
      assert.deepEqual(
        reversed.map(({ id, org, note }) => [id, org, note]),
        [
          [2, 8, "four"],
          [1, 5, null],
        ],
      );
    },
    {
      logQuery(q) {
        if (/^update /i.test(q)) updates.push(q);
      },
    },
  );

  contract(
    "batchUpdate respects visibility, callbacks, and sequential escape hatches",
    async (repo, make) => {
      const batch = [
        { id: 1, set: { note: "first" } },
        { id: 2, set: { note: "second" } },
      ];
      await assert.rejects(async () => repo.scope(eq(users.org, 1)).batchUpdate(batch), {
        code: "NOT_FOUND",
      });
      assert.equal((await repo.findById(1)).note, "new");
      await repo.softDeleteById(2);
      await assert.rejects(async () => repo.batchUpdate(batch), { code: "NOT_FOUND" });
      assert.equal((await repo.findById(1)).note, "new");
      assert.equal((await repo.withDeleted().batchUpdate(batch)).length, 2);
      await repo.restoreById(2);
      const events = [];
      const observed = make({
        hooks: {
          afterUpdate(row, ctx) {
            events.push(row.id);
            ctx.afterCommit(() => {
              events.push("done:" + row.id);
            });
          },
        },
      });
      await observed.batchUpdate(batch);
      assert.deepEqual(events, [1, 2, "done:1", "done:2"]);
      events.length = 0;
      await assert.rejects(
        async () => observed.batchUpdate([...batch, { id: 999, set: { note: "fail" } }]),
        { code: "NOT_FOUND" },
      );
      assert.deepEqual(events, [1, 2]);
      const changed = await repo.batchUpdate([
        { id: 1, set: {} },
        { id: 2, set: { id: 8 } },
        { id: 8, set: { note: "moved" } },
      ]);
      assert.deepEqual(
        changed.map((row) => row.id),
        [1, 8, 8],
      );
      assert.equal(changed[2].note, "moved");
    },
  );

  contract("conflict policies, version checks and transactional patches", async (repo, make) => {
    const r = make({
      versionColumn: users.version,
      writable: { insert: ["id", "org", "email", "note"], update: ["note"] },
    });
    const counted = await r.batchInsert([seed[0], { id: 4, org: 1, email: "d" }], {
      countAffected: true,
      onConflictDoNothing: true,
      chunkSize: 1,
    });
    assert.equal(counted.affectedRows, 1);
    assert.equal(await r.insertOrIgnore(seed[0]), null);
    await assert.rejects(async () => r.updateById(1, { org: 5 }), /writable/);
    await assert.rejects(async () => r.batchInsert([{ ...seed[0], deleted: "x" }]), /writable/);
    await assert.rejects(
      async () => r.updateMany({ where: eq(users.id, 1), set: { org: 5 } }),
      /writable/,
    );
    assert.equal((await r.updateById(1, { note: "keep" }, { expectedVersion: 1 })).version, 2);
    await assert.rejects(async () => r.updateById(1, { note: "stale" }, { expectedVersion: 1 }), {
      code: "OPTIMISTIC_LOCK",
    });
    await assert.rejects(async () =>
      r.batchUpdate([
        { id: 1, set: { note: "rollback" } },
        { id: 99, set: { note: "missing" } },
      ]),
    );
    assert.equal((await r.findById(1)).note, "keep");
    assert.equal(
      await r.upsert([{ ...seed[0], note: "keep" }], { skipUnchanged: true, returning: false }),
      0,
    );
    await r.upsert(
      [
        { ...seed[0], org: 9 },
        { ...seed[1], note: null },
      ],
      { updateMode: "provided" },
    );
    assert.equal((await r.findById(1)).note, "keep");
    assert.equal((await r.findById(1)).org, 1);
    assert.equal((await r.findById(2)).note, null);
    const created = await repo.findOrCreate({ email: "e" }, { id: 5, org: 5, note: "keep" });
    assert.equal(created.created, true);
    assert.equal((await repo.findOrCreate({ email: "e" }, { id: 6, org: 3 })).created, false);
    assert.equal((await repo.firstOrCreate({ email: "e" }, { id: 6, org: 3 })).org, 5);
    const row = await repo.updateOrCreate({ email: "e" }, { id: 6, org: 3 });
    assert.equal(row.org, 3);
    assert.equal(row.note, "keep");
    assert.equal(row.id, 5);
    await assert.rejects(
      async () => repo.firstOrCreate({}, { id: 8, org: 8, email: "x" }),
      /unique/,
    );
    assert.equal(
      (await r.upsertOne({ ...seed[0], note: "changed" }, { updateColumns: ["note"] })).version,
      3,
    );
  });

  contract("owner-bound pivot sync, metadata and rollback", async (repo, make, client) => {
    const links = table("links", {
      userId: integer("user_id").notNull(),
      roleId: integer("role_id").notNull(),
      label: text(),
    });
    const create =
      "create table links(user_id integer not null,role_id integer not null check(role_id>0),label text,unique(user_id,role_id))";
    if (isPg) await client.exec(create);
    else client.raw.exec(create);
    const pivot = (isPg ? createPgPivot : createSqlitePivot)(isPg ? client.db : client, links, {
      ownerColumn: links.userId,
      relatedColumn: links.roleId,
    });
    assert.deepEqual((await pivot.attach(1, [1, 2, 2])).attached, [1, 2]);
    await pivot.attach(2, [2]);
    assert.deepEqual(await pivot.sync(1, [{ roleId: 1, label: "admin" }, 3]), {
      attached: [3],
      detached: [2],
      updated: [1],
    });
    assert.deepEqual((await pivot.syncWithoutDetaching(1, [2])).attached, [2]);
    assert.deepEqual((await pivot.toggle(1, [3])).detached, [3]);
    await assert.rejects(async () => pivot.sync(1, [{ roleId: 5, userId: 2 }]), /pivot/);
    await assert.rejects(async () => pivot.sync(1, [-1]));
    assert.deepEqual((await pivot.sync(1, [])).detached.sort(), [1, 2]);
    assert.deepEqual((await pivot.detach(2, [2])).detached, [2]);
  });

  contract("stable chunking, pruning caps and factory states", async (repo) => {
    const factory = defineFactory(users, ({ sequence }) => ({
      id: sequence + 10,
      org: 4,
      email: "x" + sequence,
    }));
    const state = factory.state({ note: "admin" });
    assert.equal(state.make().note, "admin");
    assert.equal((await factory.create(repo)).id, 12);
    assert.equal((await factory.createMany(repo, 4)).totalRows, 4);
    const scoped = repo.scope(eq(users.org, 4));
    const seen = [];
    for await (const row of scoped.lazyById({ chunkSize: 2 })) {
      seen.push(row.id);
      await repo.updateById(row.id, { org: 5 });
    }
    assert.deepEqual(seen, [12, 13, 14, 15, 16]);
    assert.equal(await repo.eachById(() => false), 1);
    assert.equal(await repo.chunkById(2, () => false), 2);
    const pruneOpts = { where: eq(users.org, 5), maxRows: 3, chunkSize: 2 };
    assert.deepEqual(await repo.prune({ ...pruneOpts, dryRun: true }), { matched: 3, deleted: 0 });
    await assert.rejects(async () => repo.prune({}), /where/);
    assert.deepEqual(await repo.prune(pruneOpts), { matched: 3, deleted: 3 });
    assert.equal(await repo.count(), 5);
  });

  const queries = [];
  contract(
    "indexed composite cursors keep one query per page across ties",
    async (repo, make, client) => {
      const indexSql = "create index people_order on people(org, id)";
      if (isPg) await client.exec(indexSql);
      else client.raw.exec(indexSql);
      for (const [orgDir, idDir, expected] of [
        ["asc", "asc", [1, 3, 2]],
        ["desc", "desc", [2, 3, 1]],
        ["desc", "asc", [2, 1, 3]],
        ["asc", "desc", [3, 1, 2]],
      ]) {
        const orderBy = [
          { key: "org", column: users.org, direction: orgDir },
          { key: "id", column: users.id, direction: idDir },
        ];
        let after = null;
        for (const id of expected) {
          queries.length = 0;
          const page = await repo.cursorPaginate({ orderBy, after, limit: 1 });
          assert.equal(page.items[0].id, id);
          assert.equal(queries.length, 1);
          if (after && orgDir === idDir) {
            const { query, params } = queries[0];
            assert.doesNotMatch(query, /\bor\b/i);
            if (!isPg) {
              const plan = client.raw.prepare("explain query plan " + query).all(...params);
              assert.ok(
                plan.some(({ detail }) => /SEARCH people USING INDEX people_order/i.test(detail)),
              );
            }
          }
          after = page.nextCursor;
        }
        assert.equal(after, null);
      }
    },
    {
      logQuery(query, params) {
        queries.push({ query, params });
      },
    },
  );

  contract("bidirectional keysets, aggregates and arithmetic", async (repo) => {
    const order = {
      orderBy: [{ key: "org", column: users.org, direction: "asc" }],
      tieBreaker: "id",
      limit: 1,
    };
    const first = await repo.cursorPaginate({ ...order, after: null });
    const second = await repo.cursorPaginate({ ...order, after: first.nextCursor });
    const back = await repo.cursorPaginate({ ...order, before: second.prevCursor });
    assert.equal(first.items[0].id, 1);
    assert.equal(second.items[0].id, 3);
    assert.deepEqual(back.items, first.items);
    await assert.rejects(async () => repo.cursorPaginate({ ...order, after: "invalid" }), /cursor/);
    assert.equal((await repo.latest(users.id)).id, 3);
    assert.equal((await repo.oldest(users.id)).id, 1);
    const org = repo.scope(eq(users.org, 1));
    assert.equal((await org.aggregate({ select: { total: count() } })).total, 2);
    assert.equal(
      (await repo.groupBy({ by: [users.org], select: { org: users.org, total: count() } })).length,
      2,
    );
    assert.equal((await repo.incrementById(1, users.version, 5)).version, 6);
    assert.equal((await repo.decrementById(1, users.version)).version, 5);
  });

  contract("replication, lifecycle events and both returning overloads", async (repo, make) => {
    const events = [];
    const r = make({
      hooks: {
        afterSoftDelete(row) {
          events.push("delete:" + row.id);
        },
        afterRestore(row) {
          events.push("restore:" + row.id);
        },
      },
    });
    const copy = await repo.replicate(1, { id: 5, email: "new" });
    assert.equal(copy.org, 1);
    await r.softDeleteById(5);
    await r.restoreById(5);
    assert.deepEqual(events, ["delete:5", "restore:5"]);
    const facade = isPg ? enhancePg(repo.db) : enhanceSqlite(repo.client);
    assert.equal(
      await facade.updateMany(users, { set: { note: "set" }, where: eq(users.id, 5) }),
      1,
    );
    assert.equal(
      (await facade.upsert(users, [{ ...seed[0], note: "new" }], { target: users.id }))[0].note,
      "new",
    );
  });

  contract("protected deleted conflicts, pruning helpers and seeding", async (repo, make) => {
    const observer = make({ updatedAtColumn: users.note, now: () => "changed" });
    assert.equal(await observer.upsert([seed[0]], { skipUnchanged: true, returning: false }), 0);
    assert.equal((await observer.touch(1)).note, "changed");
    await repo.softDeleteById(1);
    await assert.rejects(async () => repo.updateOrCreate({ email: "a" }, { id: 8, org: 9 }), {
      code: "NOT_FOUND",
    });
    assert.equal((await repo.onlyDeleted().findById(1)).org, 1);
    const prune = definePruner(repo.onlyDeleted(), { where: () => eq(users.org, 1), maxRows: 1 });
    assert.equal((await prune.preview()).deleted, 0);
    assert.equal((await prune.run()).deleted, 1);
    await defineSeeder((db) => db.insert(seed[0])).run(repo);
    await assertRowCount(repo, 3);
  });
}
