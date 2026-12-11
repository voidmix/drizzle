import assert from "node:assert/strict";
import test from "node:test";
import {
  DbNotFoundError,
  isDbErrorCode,
  isNotFoundError,
  isRetryableDbError,
  normalizeDbError,
  orThrow,
  VoidmixDbError,
  withDbRetry,
} from "../src/index.js";

test("normalizeDbError unwraps Drizzle cause chains for PostgreSQL and SQLite codes", () => {
  const wrappedPgUnique = new Error("Failed query", {
    cause: {
      code: "23505",
      constraint_name: "idx_users_email",
      detail: "Key (email)=(a@b.com) already exists.",
      message: "duplicate key value violates unique constraint",
    },
  });

  const pgNorm = normalizeDbError(wrappedPgUnique);
  assert.equal(pgNorm.code, "UNIQUE_VIOLATION");
  assert.equal(pgNorm.dialect, "postgresql");
  assert.equal(pgNorm.constraint, "idx_users_email");
  assert.equal(pgNorm.retryable, false);
  assert.equal(isDbErrorCode(wrappedPgUnique, "UNIQUE_VIOLATION"), true);

  const pgDeadlock = { code: "40P01", message: "deadlock detected" };
  assert.equal(normalizeDbError(pgDeadlock).code, "DEADLOCK");
  assert.equal(isRetryableDbError(pgDeadlock), true);

  const sqliteBusy = {
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
    errstr: "database is locked",
    message: "database is locked",
  };
  assert.equal(normalizeDbError(sqliteBusy).code, "BUSY");
  assert.equal(normalizeDbError(sqliteBusy).dialect, "sqlite");
  assert.equal(isRetryableDbError(sqliteBusy), true);

  const custom = new VoidmixDbError(pgNorm);
  assert.equal(normalizeDbError(custom).code, "UNIQUE_VIOLATION");
});

test("withDbRetry retries transient DB errors and immediately throws non-retryable errors", async () => {
  let attempts = 0;
  const result = await withDbRetry(
    async (attempt) => {
      attempts = attempt;
      if (attempt < 3) {
        throw { code: "40001", message: "could not serialize access" };
      }
      return "ok";
    },
    { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 20 },
  );
  assert.equal(result, "ok");
  assert.equal(attempts, 3);

  let nonRetryAttempts = 0;
  await assert.rejects(() =>
    withDbRetry(
      async (attempt) => {
        nonRetryAttempts = attempt;
        throw { code: "23505", message: "unique violation" };
      },
      { maxAttempts: 4, baseDelayMs: 5 },
    ),
  );
  assert.equal(nonRetryAttempts, 1);
});

test("orThrow and DbNotFoundError unwrap sync and async values or throw cleanly", async () => {
  assert.equal(orThrow("found"), "found");
  assert.equal(await orThrow(Promise.resolve(42)), 42);

  assert.throws(
    () => orThrow(null, "User missing"),
    (err: unknown) =>
      isNotFoundError(err) && err.code === "NOT_FOUND" && err.message === "User missing",
  );

  await assert.rejects(
    () =>
      orThrow(Promise.resolve(undefined), () => new DbNotFoundError("Gone", { entity: "User" })),
    (err: unknown) => isNotFoundError(err) && err.entity === "User" && err.message === "Gone",
  );
});
