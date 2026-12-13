# Transactions and observers

[Documentation](../README.md)

Use a [managed client](clients.md) to register work that should run only after a successful commit. The PostgreSQL examples use the `people` repository from the [repository guide](repositories.md#views-and-reads) and a [tagged cache](caching.md).

## PostgreSQL

Bind the repository to the transaction with `withTx(tx)`. The new repository retains its scopes and extensions. Calls on the original repository still use its original connection.

```ts
import { invalidateTags } from "@voidmix/drizzle/cache";

await pg.transaction(
  async (tx, ctx) => {
    await people.withTx(tx).updateByIdOrThrow(userId, { name: "Alice" });
    ctx.afterCommit(() => invalidateTags(cache, ["users"]));
  },
  { isolationLevel: "serializable", statementTimeoutMs: 5000, lockTimeoutMs: 500 },
);
```

PostgreSQL retries serialization failures and deadlocks by default. The entire transaction callback may run again. Use `onRetry` for notifications and `accessMode` to control read/write access. Only override `shouldRetry` when you know the operation is safe to replay.

For row locks, call `pgFindForUpdate(tx, { table, where, orderBy, limit, skipLocked: true })` from `@voidmix/drizzle/pg/query`. Choose `skipLocked` to skip busy rows or `noWait` to fail immediately. For application-defined lock keys, use `pgWithAdvisoryLock` or `pgTryWithAdvisoryLock`.

## SQLite

Use `client.transaction` or `repo.inTransaction`. The callback and any deferred work must finish synchronously. Nested transactions use savepoints. Releasing a savepoint transfers its deferred callbacks to the parent. Rolling it back discards those callbacks.

```ts
sqlite.transaction((ctx) => {
  const note = notesRepo.insert({ title: "Draft" });
  ctx.afterCommit(() => {
    console.log("Saved note", note.id);
  });
});
```

**If a deferred callback fails, the write has already committed.** Both clients report post-commit failures in an `AggregateError`. Retry the failed side effect separately.

## Repository observers

Set `hooks` or pass an ordered `observers` array when creating a repository.

- `beforeInsert` returns the row to insert.
- `afterInsert`, `afterUpdate`, `afterSoftDelete`, and `afterRestore` receive the resulting row and a context.
- `afterDelete` receives the permanently deleted row's ID and a context.

Observers run inline for single-row methods and methods that call them. An `afterUpdate` observer makes [`batchUpdate`](repositories.md#updating-different-rows) execute sequentially so each callback sees the state of its own write. Set-based writes, conflict helpers, and direct Drizzle queries do not emit individual row events. To register `ctx.afterCommit` from an observer, use a repository bound to a managed client transaction.

## Errors and timings

Use `isNotFoundError(error)` to recognize a missing record and `isDbErrorCode(error, "UNIQUE_VIOLATION")` to recognize a unique constraint violation. Both helpers come from `@voidmix/drizzle`. Use `normalizeDbError` for other driver errors.

```ts
import { createDbMonitor } from "@voidmix/drizzle";

const monitor = createDbMonitor({
  slowThresholdMs: 200,
  onSlowOperation: (event) => console.warn(event.name, event.durationMs),
  onError: (event) => console.error(event.name, event.code),
});

const total = await monitor.measure("users.count", () => people.count());
```

Only operations wrapped in `measure` emit events. Use `onOperation` to receive every result. Events include timing, status, and a normalized code on failure. They exclude SQL parameters. See [query debugging](debugging.md) for automatic per-statement timings and slow query logs.
