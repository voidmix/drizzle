import assert from "node:assert/strict";
import test from "node:test";
import { createQueryDebugger, formatSql } from "@voidmix/drizzle/debug";
import { createPgClient } from "@voidmix/drizzle/pg/client";
import { createSqliteClient } from "@voidmix/drizzle/sqlite/client";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const notes = sqliteTable("notes", { id: integer().primaryKey(), body: text() });

function open(t, debug) {
  const client = createSqliteClient({ path: ":memory:", debug });
  t.after(() => client.close());
  client.raw.exec("create table notes(id integer primary key, body text)");
  return client;
}

test("default clients hand Drizzle the original driver", async (t) => {
  const client = open(t);
  assert.equal(client.db.$client, client.raw);
  const pg = createPgClient({ url: "postgres://localhost" });
  try {
    assert.equal(pg.db.$client, pg.sql);
  } finally {
    await pg.close();
  }
});

test("formatSql accepts builders, compiled SQL and raw text and keeps bind markers", (t) => {
  const client = open(t);
  const query = client.db.select().from(notes).where(eq(notes.body, "hidden"));
  const display = formatSql(query, "sqlite");
  assert.match(display, /SELECT\n/);
  assert.match(display, /WHERE\s+.*\?/);
  assert.doesNotMatch(display, /hidden/);
  assert.equal(formatSql(query.toSQL(), "sqlite"), display);
  assert.match(formatSql("select * from notes where id = $1", "postgresql"), /WHERE\s+id = \$1/);
  const unsupported = "select 'unterminated";
  assert.equal(formatSql(unsupported, "sqlite"), unsupported);
});

test("SQLite debug logs executions including reused statements, with no duplicate preparation events", (t) => {
  const events = [];
  const client = open(
    t,
    createQueryDebugger({ slowThresholdMs: 0, logger: (e) => events.push(e) }),
  );
  const repo = client.repo(notes, { idColumn: notes.id });
  const row = client.transaction(() => repo.insert({ body: "private value" }));
  const prepared = client.db
    .select()
    .from(notes)
    .where(eq(notes.id, sql.placeholder("id")))
    .prepare();
  assert.equal(events.length, 1);
  assert.deepEqual(prepared.get({ id: row.id }), row);
  assert.deepEqual(prepared.all({ id: row.id }), [row]);
  assert.equal(client.db.run(sql`delete from notes where id = ${row.id}`).changes, 1);
  assert.equal(events.length, 4);
  assert.match(events[0].sql, /INSERT INTO/);
  assert.match(events[1].sql, /SELECT\n/);
  assert.equal(events[1].sql, events[2].sql);
  assert.doesNotMatch(JSON.stringify(events), /private value/);
  for (const event of events) {
    assert.equal(event.dialect, "sqlite");
    assert.equal(event.slow, true);
    assert.equal(event.status, "ok");
    assert.ok(event.durationMs >= 0);
    assert.match(event.sql, /\?/);
  }
});

test("slow filtering skips fast successes but keeps preparation and execution errors", (t) => {
  const events = [];
  const client = open(
    t,
    createQueryDebugger({
      slowThresholdMs: 1e6,
      format: false,
      logger: (e) => events.push(e),
    }),
  );
  client.db.run(sql`insert into notes values (1, ${"secret"})`);
  assert.deepEqual(events, []);
  assert.throws(() => client.db.get(sql`select * from missing`));
  assert.throws(() => client.db.run(sql`insert into notes values (1, ${"secret"})`));
  assert.equal(events.length, 2);
  assert.equal(events[0].sql, "select * from missing");
  assert.equal(events[1].code, "UNIQUE_VIOLATION");
  assert.doesNotMatch(JSON.stringify(events), /secret|constraint failed/);
  for (const event of events) {
    assert.equal(event.slow, false);
    assert.equal(event.status, "error");
  }
});

test("debug logging cannot fail writes or replace driver errors", async (t) => {
  for (const threshold of [-1, Infinity, NaN]) {
    assert.throws(() => createQueryDebugger({ slowThresholdMs: threshold }), RangeError);
  }
  for (const fail of [
    () => {
      throw Error("sink");
    },
    async () => {
      throw Error("sink");
    },
  ]) {
    let calls = 0;
    const client = open(
      t,
      createQueryDebugger({
        logAll: true,
        logger() {
          calls++;
          return fail();
        },
      }),
    );
    assert.equal(client.db.run(sql`insert into notes values (1, 'a')`).changes, 1);
    assert.throws(() => client.db.run(sql`insert into notes values (1, 'b')`), /insert into notes/);
    assert.equal(calls, 2);
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test("sample only fast successes before formatting and keep slow queries and failures", (t) => {
  const events = [];
  const config = { logAll: true, sampleRate: 0, logger: (event) => events.push(event) };
  const client = open(t, createQueryDebugger({ ...config, slowThresholdMs: 1e6 }));
  assert.equal(client.db.get(sql`select 1 as id`).id, 1);
  assert.equal(events.length, 0);
  assert.throws(() => client.db.get(sql`select * from missing`));
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "error");
  const slow = open(t, createQueryDebugger({ ...config, slowThresholdMs: 0 }));
  slow.db.get(sql`select 1`);
  assert.equal(events.length, 2);
  assert.ok(events[1].slow);
  const random = t.mock.method(Math, "random", () => 0.75);
  const sampled = open(
    t,
    createQueryDebugger({ ...config, sampleRate: 0.5, slowThresholdMs: 1e6 }),
  );
  sampled.db.get(sql`select 2`);
  assert.equal(events.length, 2);
  random.mock.mockImplementation(() => 0.25);
  sampled.db.get(sql`select 3`);
  assert.equal(events.length, 3);
  assert.match(events[2].sql, /SELECT\s+3/);
});

test("large statements keep their exact SQL and native bindings are reused", (t) => {
  const events = [];
  const debug = createQueryDebugger({
    logAll: true,
    maxFormatLength: 10,
    logger: (event) => events.push(event),
  });
  const raw = open(t).raw;
  const wrapped = debug.wrapSqlite(raw);
  assert.equal(wrapped.prepare, wrapped.prepare);
  const statement = "select ? as value";
  const stmt = wrapped.prepare(statement);
  assert.equal(stmt.get, stmt.get);
  assert.equal(stmt.setReturnArrays, stmt.setReturnArrays);
  assert.equal(stmt.get("first").value, "first");
  assert.equal(stmt.get("second").value, "second");
  assert.equal(wrapped.prepare("select 1").get()["1"], 1);
  assert.deepEqual(
    events.map((e) => e.sql),
    [statement, statement, "SELECT\n  1"],
  );
});

test("debug option bounds are validated at creation", () => {
  for (const value of [-1, Infinity, NaN, 1.01]) {
    assert.throws(() => createQueryDebugger({ sampleRate: value }), /sampleRate/);
  }
  for (const value of [-1, Infinity, NaN, 1.5]) {
    assert.throws(() => createQueryDebugger({ formatCacheSize: value }), /formatCacheSize/);
    assert.throws(() => createQueryDebugger({ maxFormatLength: value }), /maxFormatLength/);
  }
});
