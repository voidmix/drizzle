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
}
