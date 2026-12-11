import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import {
  abs,
  buildKeysetCursor,
  caseWhen,
  ceil,
  chunkArray,
  coalesce,
  computeSafeBatchSize,
  concatWithSeparator,
  conflictUpdateColumns,
  contains,
  currentDate,
  currentTime,
  currentTimestamp,
  decrement,
  endsWith,
  escapeLikePattern,
  extractKeysetCursor,
  floor,
  increment,
  length,
  literal,
  lower,
  mod,
  nest,
  nullif,
  omitColumns,
  pickColumns,
  power,
  resolveTableColumnKey,
  round,
  sqrt,
  startsWith,
  substring,
  toSql,
  trim,
  upper,
  whereAll,
  whereAny,
} from "../src/index.js";

const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name"),
  score: integer("score").notNull(),
  createdAt: timestamp("created_at").notNull(),
});

test("omitColumns, pickColumns, and resolveTableColumnKey work accurately", () => {
  const safeCols = omitColumns(users, ["passwordHash"]);
  assert.deepEqual(Object.keys(safeCols).sort(), [
    "createdAt",
    "displayName",
    "email",
    "id",
    "score",
  ]);
  assert.equal("passwordHash" in safeCols, false);

  const minimalCols = pickColumns(users, ["id", "email"]);
  assert.deepEqual(Object.keys(minimalCols).sort(), ["email", "id"]);

  assert.equal(resolveTableColumnKey(users, users.passwordHash), "passwordHash");
  assert.equal(resolveTableColumnKey(users, users.createdAt), "createdAt");
});

test("conflictUpdateColumns excludes specified keys and maps remaining to excluded.*", () => {
  const set = conflictUpdateColumns(users, ["id"]);
  assert.deepEqual(Object.keys(set).sort(), [
    "createdAt",
    "displayName",
    "email",
    "passwordHash",
    "score",
  ]);
  assert.equal("id" in set, false);
});

test("whereAll and whereAny ignore falsy conditions cleanly", () => {
  assert.equal(whereAll(undefined, null, false), undefined);
  assert.equal(whereAny(undefined, null, false), undefined);

  const single = eq(users.id, "u1");
  assert.equal(whereAll(undefined, single, false), single);
  assert.equal(whereAny(null, single, undefined), single);

  assert.ok(whereAll(eq(users.id, "u1"), eq(users.email, "a@b.com")));
  assert.ok(whereAny(eq(users.id, "u1"), eq(users.email, "a@b.com")));
});

test("universal SQL functions construct typed SQL wrappers", () => {
  assert.ok(caseWhen([], "fallback"));
  assert.ok(caseWhen([{ when: eq(users.id, "u1"), value: "admin" }], "member"));
  assert.ok(coalesce(users.displayName, "Anonymous"));
  assert.ok(nullif(users.displayName, ""));
  assert.ok(lower(users.email));
  assert.ok(upper(users.email));
  assert.ok(trim(users.email));
  assert.ok(length(users.email));
  assert.ok(substring(users.email, 1, 5));
  assert.ok(substring(users.email, 2));
  assert.ok(concatWithSeparator(" - ", users.id, users.email));
  assert.ok(abs(users.score));
  assert.ok(ceil(users.score));
  assert.ok(floor(users.score));
  assert.ok(round(users.score, 2));
  assert.ok(round(users.score));
  assert.ok(mod(users.score, 10));
  assert.ok(power(users.score, 2));
  assert.ok(sqrt(users.score));
  assert.ok(currentTimestamp());
  assert.ok(currentDate());
  assert.ok(currentTime());
  assert.ok(literal("static"));
  assert.ok(nest(eq(users.id, "u1")));
  assert.equal(escapeLikePattern("100%_off\\deal"), "100\\%\\_off\\\\deal");
  assert.ok(contains(users.email, "100%"));
  assert.ok(startsWith(users.email, "user_"));
  assert.ok(endsWith(users.email, ".com"));
  assert.ok(increment(users.score, 5));
  assert.ok(decrement(users.score));
});

test("buildKeysetCursor, extractKeysetCursor, and toSql work for multi-column cursors", () => {
  const specs = [
    { key: "createdAt", column: users.createdAt, direction: "desc" as const },
    { key: "id", column: users.id, direction: "asc" as const },
  ];

  const firstPage = buildKeysetCursor(specs, null);
  assert.equal(firstPage.where, undefined);
  assert.equal(firstPage.orderBy.length, 2);

  const payload = extractKeysetCursor(
    { createdAt: new Date("2026-01-01T00:00:00.000Z"), id: "u_10" },
    specs,
  );
  assert.deepEqual(payload, { createdAt: "2026-01-01T00:00:00.000Z", id: "u_10" });

  const nextPage = buildKeysetCursor(specs, payload);
  assert.ok(nextPage.where);
  assert.equal(nextPage.orderBy.length, 2);

  const compiled = toSql({ toSQL: () => ({ sql: "select 1", params: [1] }) });
  assert.deepEqual(compiled, { sql: "select 1", params: [1] });
});

test("chunkArray and computeSafeBatchSize respect bounds", () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunkArray([], 3), []);
  assert.deepEqual(chunkArray([1, 2], 0), [[1], [2]]);

  assert.equal(computeSafeBatchSize(10, 900), 90);
  assert.equal(computeSafeBatchSize(0, 900), 900);
  assert.equal(computeSafeBatchSize(5000, 900), 1);
});
