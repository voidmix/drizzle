# Repositories

[Documentation](../README.md)

A repository binds a Drizzle table to a [client](clients.md). The examples use a PostgreSQL client `pg`. SQLite exposes the same operations synchronously.

The `users` table has a generated numeric ID, a unique email, a name, and an organization ID. The database defaults `status` to `"active"` and `version` to 1. The repository manages `updatedAt` and the nullable `deletedAt` timestamp.

## Views and reads

Create the base repository once per client. Reuse it for common reads, then derive a scope or transaction-bound view when needed. Keep request-specific views local to the request.

```ts
import { count, eq, gt } from "drizzle-orm";

const people = pg
  .repo(users, {
    idColumn: users.id,
    versionColumn: users.version,
    deletedAtColumn: users.deletedAt,
    updatedAtColumn: users.updatedAt,
    writable: { insert: ["email", "orgId", "name"], update: ["name"] },
  })
  .extend((base) => ({
    ofOrg: (id: number) => base.scope(eq(users.orgId, id)),
    active: () => base.scope(eq(users.status, "active")),
  }));

const active = people.ofOrg(42).active();
const names = await active.pluck(users.name);
const total = await active.aggregate({ select: { total: count() } });
const byOrg = await people.groupBy({
  by: [users.orgId],
  select: { org: users.orgId, total: count() },
});
```

`scope(sql)` returns a new repository. Filters combine with AND and survive extensions and transaction binding. Scoped reads, updates and deletes target matching rows. Updates can move a row out of scope. Raw Drizzle access remains unrestricted. Enforce tenant authorization independently.

- `findById(id)` returns a row or `null`. `findByIdOrThrow(id)` throws `DbNotFoundError` when the row is missing.
- `findMany()` runs a single select. Use `paginate({ page, pageSize, orderBy })` when you also need an offset page and total. The underlying count query is skipped when the first page contains fewer items than the requested page size.
- `value(column, where?)` returns one value or null. `sole(where?)` throws on zero or multiple matches. `latest(column)` and `oldest(column)` use database ordering. `findByIdsOrThrow(ids)` requires every distinct ID. `doesntExist(where)` negates existence.

## Writes and conflicts

Use the root repository for inserts. Pass every required attribute explicitly. A repository with an arbitrary SQL scope or a deleted-only view rejects inserts, creation helpers, replication, and upserts.

```ts
const { row, created } = await people.findOrCreate(
  { email: "alice@example.org" },
  { name: "Alice", orgId: 42 },
);
await people.updateByIdOrThrow(row.id, { name: "Al" }, { expectedVersion: row.version });
```

Configure `writable.insert` and `writable.update` to reject unexpected fields on their respective write paths. The conflict set also respects the update allowlist. With `versionColumn`, use a separate non-null integer with a database default. Updates increment the version. An expected version adds an atomic predicate. Missing, invisible and stale rows all raise `DbOptimisticLockError` for checked writes. An unchecked write still proceeds. Raw queries bypass repository policies.

### Choose a write method

- `findOrCreate(match, values)` — Supply a complete unique constraint as a nonempty match with non-null values. Reads first, inserts with a conflict target, then reads back if another writer won. An invisible conflict or concurrent removal can yield a not-found error.
- `firstOrCreate` / `updateOrCreate` — Return the row. `firstOrCreate` leaves existing rows untouched. `updateOrCreate` uses a conflict update, preserving omitted fields and the match keys. Supply disjoint objects that form a valid insert. Values must satisfy both insert and update policies. A hidden deleted row must be restored or addressed explicitly with `withDeleted()`.
- `insertOrIgnore` / `replicate` — Return null on an ignored conflict, or copy an existing row with overrides. Replication drops the configured ID, managed lifecycle and version fields, generated columns and fields outside the insert policy. Supply any required replacement keys.
- [`batchUpdate`](#updating-different-rows) applies different patches to existing rows in one transaction.
- `incrementById` / `decrementById` / `touch` — Atomic arithmetic on a numeric column, or a timestamp update requiring `updatedAtColumn`.

### Bulk operations

For a batch of `rows` with unique email addresses, choose `batchInsert` to skip conflicts or `upsert` to update selected fields.

```ts
const rows = [{ email: "bea@example.org", orgId: 42, name: "Bea" }];
const stats = await people.batchInsert(rows, {
  chunkSize: 500,
  onConflictDoNothing: true,
  countAffected: true,
});
const changed = await people.upsert(rows, {
  target: users.email,
  updateColumns: ["name"],
  updateMode: "provided",
  skipUnchanged: true,
  returning: false,
});
```

`batchInsert` reports the input count as `totalRows`. Set `countAffected: true` to include the driver's `affectedRows`. For `upsert`, `returning: false` returns the affected count and avoids transferring the rows.

By default, omitted properties still take their insert defaults. Use `updateMode: "provided"` for heterogeneous patches. Undefined is omitted and null is explicit. Keep conflict keys unique within each batch. `targetWhere` selects a partial index. `setWhere` and `skipUnchanged` can skip updates, so returned rows may be fewer than inputs.

Use `updateMany({ where, set })` for a shared patch. Both `updateMany` and `deleteWhere` require a predicate. Single-chunk inserts, upserts, and deletions by ID skip extra transaction round trips.

For large imports, keep adjacent rows in the same shape when using `updateMode: "provided"`. Each change in the set of supplied fields starts a separate group of statements.

### Updating different rows

Use `batchUpdate` when each ID needs its own values. Both PostgreSQL and SQLite combine compatible patches into one `UPDATE … FROM (VALUES …) RETURNING` per chunk. SQLite returns the array synchronously.

```ts
const renamed = await people.batchUpdate(
  [
    { id: 9, set: { name: "Ada" }, expectedVersion: 3 },
    { id: 4, set: { name: "Lin" } },
  ],
  { chunkSize: 200 },
);
```

- Results follow input order, even when the database returns rows in a different order. A repeated ID starts a new chunk so each update sees the previous version and returns its own result.
- Each patch can change different columns. An omitted or `undefined` field keeps its previous value. An explicit `null` clears a nullable field. Managed timestamps, version increments, writable fields, scopes, and soft-delete visibility still apply.
- A missing or invisible row raises `DbNotFoundError`. A checked write that misses raises `DbOptimisticLockError`. Any failure rolls back every chunk.
- `chunkSize` defaults to 500. The planner also limits bound values per statement, so wide patches may use smaller chunks. Use stable, unique scalar IDs in the same representation returned by Drizzle.

SQL may update distinct IDs within one statement in any order. Use `{ chunkSize: 1 }` when a trigger, a unique constraint, or a dependency between rows requires strictly sequential writes. Repositories with `afterUpdate` observers, custom single-row update methods, or Drizzle update callbacks keep the sequential path. Individual ID changes, SQL expressions, and empty patches without managed fields also use the single-row method.

## Soft deletes and restoration

Configure `deletedAtColumn` to hide soft-deleted rows from ordinary reads. Use `withDeleted()` for all rows, `onlyDeleted()` for deleted rows, or `includeDeleted` for one read.

```ts
const userId = row.id;
await people.softDeleteById(userId);
const deleted = await people.findById(userId, { includeDeleted: true });
await people.restoreById(userId);
```

`softDeleteWhere(where)` and `restoreWhere(where)` return affected counts.

**Hard deletes are permanent.** `deleteById`, `forceDeleteById`, `deleteWhere`, `deleteByIds`, and pruning can remove both live and deleted rows. Explicit scopes and deleted-only views still constrain them.

## Relationship writes

For a many-to-many relationship, define a join table such as `userRoles` with a unique pair of `userId` and `roleId` and an optional `label`.

```ts
import { createPgPivot } from "@voidmix/drizzle/pg/query";

const roles = createPgPivot(pg.db, userRoles, {
  ownerColumn: userRoles.userId,
  relatedColumn: userRoles.roleId,
});
await roles.attach(userId, [1, 2]);
const changes = await roles.sync(userId, [{ roleId: 1, label: "admin" }, 3]);
```

Use `createSqlitePivot(client, table, options)` from `/sqlite/query` for SQLite. Use consistent scalar IDs. Provide related IDs or objects keyed by the table's JS properties. Omit the owner from each object. Duplicate IDs use the last payload. Each operation reads the owner's links and applies changes transactionally. PostgreSQL serializes cooperating operations with a transaction advisory lock. External writers need their own coordination.

`sync` replaces the owner's set, so **an empty array removes all links for that owner**. `syncWithoutDetaching` preserves omitted links. `attach`, `detach` and `toggle` operate on specified IDs. Results contain `attached`, `detached` and `updated` arrays.

## Pagination and traversal

End the sort order with a unique key. For example, when users share the same `updatedAt` timestamp, `tieBreaker: "id"` adds the ID in ascending order. You can also specify each sort column explicitly.

For deep pages, index the equality filters followed by the ordering columns. For example, an organization-scoped query ordered by ascending `score` and `id` can use an index on `(org_id, score, id)`. When all sort columns are non-nullable and use the same direction, the cursor uses a row comparison. Nullable keys and mixed directions use explicit comparisons to preserve ordering. Check the execution plan with representative data.

```ts
const order = {
  orderBy: [{ key: "updatedAt", column: users.updatedAt, direction: "desc" }],
  tieBreaker: "id",
  limit: 25,
} as const;
const first = await active.cursorPaginate({ ...order, after: null });
if (first.nextCursor) {
  const second = await active.cursorPaginate({ ...order, after: first.nextCursor });
  if (second.prevCursor) {
    const previous = await active.cursorPaginate({ ...order, before: second.prevCursor });
  }
}

for await (const rows of active.iterate({ chunkSize: 500 })) {
  await processRows(rows);
}
```

Use one of `cursor`, `after` or `before`. Bidirectional mode validates payload structure, returns `prevCursor` and reports `hasMore` in the requested direction. Existing `cursor` calls can opt into `strict: true`. Cursor keys must match the selected table and column. Keep ordering and filters stable.

`lazyById` yields rows. `iterate` yields batches. `chunkById(size, visit)` and `eachById(visit, options?)` stop on false. Use a stable, unique, non-null ID. Walks issue multiple queries without a snapshot by default. SQLite uses synchronous iterators and callbacks.

## Pruning

Preview the rows before permanently removing them. This example limits the operation to 100 soft-deleted users with positive IDs.

```ts
import { definePruner } from "@voidmix/drizzle";

const cleanup = definePruner(people.onlyDeleted(), {
  where: () => gt(users.id, 0),
  maxRows: 100,
  chunkSize: 25,
});
const preview = await cleanup.preview();
```

`cleanup.run()` and `repo.prune({ where, maxRows, chunkSize })` permanently remove matches, rechecking the predicate when deleting. Use `dryRun: true` to preview without writes. Counts report matched and deleted rows. Batches can commit independently unless you supply an outer transaction.

See [transactions and observers](transactions.md) for retries, post-commit work, and error handling.
