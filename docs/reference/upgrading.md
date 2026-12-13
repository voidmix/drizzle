# Upgrade notes

[Documentation](../README.md)

## Upgrading to 0.4.1

[`batchUpdate`](../guides/repositories.md#updating-different-rows) now combines compatible updates into one statement per chunk. Returned rows still follow input order. For triggers or constraints that depend on the order of individual writes, pass `{ chunkSize: 1 }` to keep sequential execution.

## Upgrading to 0.4.0

- Use columns from the repository's own table. Cursor keys must match the Drizzle property names of their columns. The repository rejects duplicate keys. Review [pagination and indexing](../guides/repositories.md#pagination-and-traversal) for composite sorts.
- Existing deletes still remove rows permanently. Configure `deletedAtColumn` and call [soft delete methods](../guides/repositories.md#soft-deletes-and-restoration) to keep rows recoverable.
- Writable fields and version checks are opt-in. Before enabling them, check insert and update allowlists and add a separate non-null integer version column with a database default. Upserts still apply insert defaults to omitted fields unless you select `updateMode: "provided"`.
- Use [managed transactions](../guides/transactions.md) for post-commit callbacks. If those callbacks fail, the transaction has already committed.

## Upgrading to 0.3.2

### Transactions and migrations

- SQLite transaction callbacks must finish synchronously. Native async functions are rejected before invocation. Returning a thenable rolls back the transaction but cannot cancel work already scheduled by a callback.
- PostgreSQL migrations acquire a transaction advisory lock on the migration connection, including with a single-connection pool. The legacy third pool argument remains accepted. Use a transaction-capable driver for locked migrations. `pg.transaction()` retries serialization failures and deadlocks by default. Supply `shouldRetry` only when other errors are safe to replay.

See [transactions and observers](../guides/transactions.md) and [migration options](../guides/migrations.md).

### Repository writes and timestamps

- `updateMany` and `deleteWhere` require an explicit SQL condition. To intentionally affect all rows, use `` sql`1 = 1` ``. Update values are checked against the table columns and can include SQL expressions.
- Repository upserts preserve the configured ID, creation time and soft-delete marker on conflict. `excludeFromUpdate` adds to those exclusions. Use `restoreById` to restore a record. Database-generated columns are omitted from conflict updates. Other omitted columns still take their insert defaults. When a conflict does nothing, `upsertOne` reads the existing record by the conflict columns. Supply their values for this fallback.
- SQLite repositories use ISO strings for TEXT timestamps, epoch milliseconds for plain INTEGER columns, and Drizzle's seconds or milliseconds conversion for `timestamp` and `timestamp_ms`. An explicit `undefined` receives the automatic timestamp. An explicit `null` is preserved.

See [writes and conflicts](../guides/repositories.md#writes-and-conflicts).

### Cursor pagination

Finish each keyset order with a unique tie-breaker. Pagination follows the database's default NULL ordering. The PostgreSQL paginator preserves fractional timestamp precision in its cursor while returning normal Drizzle rows. Restart pagination if a cursor from an older version already lost precision.

See [pagination and traversal](../guides/repositories.md#pagination-and-traversal).

### Batching and caching

- Cache namespaces now encode each segment separately. Names containing special characters (including a trailing colon) and nested namespaces use new keys. Evict old entries from persistent stores when upgrading to avoid serving stale keys. Clearing a namespace also clears its descendants.
- Batch loaders compare keys by identity unless you supply `cacheKeyFn`. Use `maxConcurrentBatches` to limit parallel calls. Namespaced `clear()` requires tag support. Await `invalidateTags` after commit to detach pending reads in this process. Shared caches across processes require backend coordination for equivalent guarantees.

See [batching and caching](../guides/caching.md).
