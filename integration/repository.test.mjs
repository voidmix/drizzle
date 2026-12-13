import assert from "node:assert/strict";
import test from "node:test";
import { eq, gt } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";
import * as sq from "drizzle-orm/sqlite-core";
import { createPgRepository } from "../dist/pg/query.js";
import { createTestPg } from "../dist/testing/pg.js";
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
  function contract(label, fn) {
    test((isPg ? "PG " : "SQLite ") + label, async (t) => {
      const client = await (isPg ? createTestPg : createTestSqlite)({ ddl });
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
}
