import assert from "node:assert/strict";
import test from "node:test";
import { createLogFormatter } from "../src/debug/format.js";
import { createQueryDebugger, type QueryEvent } from "../src/debug/index.js";

test("format cache refreshes recent templates and skips oversized SQL", () => {
  const calls: string[] = [];
  const format = (sql: string) => {
    calls.push(sql);
    return sql.toUpperCase();
  };
  const display = createLogFormatter(format, 2, 3);
  assert.equal(display("abc"), "ABC");
  assert.equal(display("d"), "D");
  assert.equal(display("abc"), "ABC");
  assert.equal(display("e"), "E");
  assert.equal(display("long"), "long");
  assert.equal(display("abc"), "ABC");
  assert.equal(display("d"), "D");
  assert.deepEqual(calls, ["abc", "d", "e", "d"]);
  const uncached = createLogFormatter(format, 0, 3);
  uncached("abc");
  uncached("abc");
  assert.equal(calls.length, 6);
});

test("a lazy PostgreSQL query is timed once across multiple consumers", async () => {
  const events: QueryEvent[] = [];
  const debug = createQueryDebugger({ logAll: true, logger: (event) => events.push(event) });
  const client = debug.wrapPg({ unsafe: (_sql: string) => Promise.resolve(42) });
  assert.equal(client.unsafe, client.unsafe);
  const query = client.unsafe("select $1");
  assert.equal(events.length, 0);
  assert.deepEqual(await Promise.all([query, query]), [42, 42]);
  assert.equal(events.length, 1);
  assert.match(events[0]!.sql, /SELECT\s+\$1/);
});

test("sampling preserves PostgreSQL failures and their original error", async () => {
  const events: QueryEvent[] = [];
  const debug = createQueryDebugger({
    sampleRate: 0,
    logAll: true,
    logger: (event) => events.push(event),
  });
  const error = Object.assign(Error("private"), { code: "23505" });
  const client = debug.wrapPg({
    unsafe: async (_sql: string) => {
      throw error;
    },
  });
  await assert.rejects(client.unsafe("insert into t values ($1)"), (e) => e === error);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.code, "UNIQUE_VIOLATION");
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
