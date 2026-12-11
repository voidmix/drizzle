import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import {
  caseWhen,
  chunkArray,
  coalesce,
  computeSafeBatchSize,
  conflictUpdateColumns,
  lower,
  omitColumns,
  pickColumns,
  upper,
  whereAll,
  whereAny,
} from "../src/index.js";

const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name"),
});

test("omitColumns and pickColumns build accurate column subsets", () => {
  const safeCols = omitColumns(users, ["passwordHash"]);
  assert.deepEqual(Object.keys(safeCols).sort(), ["displayName", "email", "id"]);
  assert.equal("passwordHash" in safeCols, false);

  const minimalCols = pickColumns(users, ["id", "email"]);
  assert.deepEqual(Object.keys(minimalCols).sort(), ["email", "id"]);
});

test("conflictUpdateColumns excludes specified keys and maps remaining to excluded.*", () => {
  const set = conflictUpdateColumns(users, ["id"]);
  assert.deepEqual(Object.keys(set).sort(), ["displayName", "email", "passwordHash"]);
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

test("caseWhen, coalesce, lower, upper construct SQL wrappers", () => {
  assert.ok(caseWhen([], "fallback"));
  assert.ok(caseWhen([{ when: eq(users.id, "u1"), value: "admin" }], "member"));
  assert.ok(coalesce(users.displayName, "Anonymous"));
  assert.ok(lower(users.email));
  assert.ok(upper(users.email));
});

test("chunkArray and computeSafeBatchSize respect bounds", () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunkArray([], 3), []);
  assert.deepEqual(chunkArray([1, 2], 0), [[1], [2]]);

  assert.equal(computeSafeBatchSize(10, 900), 90);
  assert.equal(computeSafeBatchSize(0, 900), 900);
  assert.equal(computeSafeBatchSize(5000, 900), 1);
});
