# SQL expressions

[Documentation](../README.md)

Use `@voidmix/drizzle/sql` for shared helpers and the dialect [query entry points](../reference/entry-points.md) for database-specific expressions. These examples use Drizzle tables named `users` and `projects`, a PostgreSQL client `pg`, and request parameters `req.query.sort` and `req.query.q`.

## Search and sorting

Map public sort names to columns with `resolveOrderBy`. It accepts only the map's own properties. `pgIContains` treats SQL wildcard characters in the search text literally.

```ts
import { pgCast, pgIContains, pgJsonAgg, pgJsonObject } from "@voidmix/drizzle/pg/query";
import {
  caseWhen,
  decrement,
  increment,
  omitColumns,
  resolveOrderBy,
  toSql,
} from "@voidmix/drizzle/sql";
import { asc, eq } from "drizzle-orm";

const orderBy = resolveOrderBy(
  { createdAt: users.createdAt, score: users.score, email: users.email },
  req.query.sort, // e.g. "-score" | "email:asc" | [{ field: "score", direction: "desc" }]
  { fallback: asc(users.id) },
);

const query = pg.db
  .select({
    ...omitColumns(users, ["passwordHash"]),
    scoreText: pgCast<string>(users.score, "text"),
    tier: caseWhen([{ when: eq(users.role, "admin"), value: "staff" }], "member"),
  })
  .from(users)
  .where(pgIContains(users.email, req.query.q))
  .orderBy(...orderBy);

// Inspect compiled SQL & bound params for debugging/tests
const { sql: sqlText, params } = toSql(query);
```

`toSql` exposes bound parameters for inspection. Use [`formatSql`](debugging.md#format-sql-without-executing-it) to display SQL with placeholders. Avoid logging sensitive values. Use `pickColumns` to explicitly select public fields when new table columns should stay private by default.

## Counters and JSON

Perform arithmetic in the update statement. For a one-to-many projection, group rows by the foreign key and aggregate the selected fields into JSON.

```ts
await pg.db
  .update(users)
  .set({ score: increment(users.score, 10), credits: decrement(users.credits, 1) })
  .where(eq(users.id, 1));

const grouped = await pg.db
  .select({
    userId: projects.userId,
    items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
  })
  .from(projects)
  .groupBy(projects.userId);
```

## SQLite full-text search

For an existing FTS5 virtual table named `notes_fts`, format the search text and bind it to `MATCH` as a parameter. The `prefix` option enables prefix matching.

```ts
import { formatFtsMatchQuery } from "@voidmix/drizzle/sqlite/query";

const match = formatFtsMatchQuery("first note", { prefix: true });
const results = sqlite.raw
  .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?")
  .all(match);
```

## Other expressions

- `contains`, `startsWith`, and `endsWith` escape `%`, `_`, and `\`. PostgreSQL also offers `pgIContains`, `pgIStartsWith`, and `pgIEndsWith` for case-insensitive matches.
- `pgCast` and `sqliteCast` validate type syntax and reject SQL clause keywords. `pgJsonObject` and `sqliteJsonObject` bind keys as parameters.
- `pgJsonbContains` and `pgJsonbHasKey` test JSONB values. `pgJsonbSet` and `pgJsonbRemove` accept path arrays. `sqliteJsonObject` and `sqliteJsonAgg` parse results into JavaScript values.
- `whereAll` and `whereAny` compose predicates. `buildKeysetCursor` ignores inherited keys. For repository-level paging, see [pagination and traversal](repositories.md#pagination-and-traversal).
