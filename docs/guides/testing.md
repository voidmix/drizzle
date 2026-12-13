# Testing and factories

[Documentation](../README.md)

Use the dialect-specific fixtures to test application code without a database server. Both fixtures accept `ddl`, `migrationsFolder`, `relations`, and `logger`. If you supply both setup options, the fixture runs the DDL before applying migrations.

## In-memory SQLite

The fixture returns a synchronous SQLite client. This example inserts three rows and checks how many the repository can see.

```js
import { assertRowCount, createTestSqlite, defineFactory } from "@voidmix/drizzle/testing/sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
});

const client = createTestSqlite({
  ddl: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)",
});
try {
  const repo = client.repo(notes, { idColumn: notes.id });
  const factory = defineFactory(notes, ({ sequence }) => ({ title: "Note " + sequence }));
  factory.createMany(repo, 2);
  factory.state({ title: "Draft" }).create(repo);
  await assertRowCount(repo, 3);
} finally {
  client.close();
}
```

## PostgreSQL with PGlite

Install PGlite with `bun add -d @electric-sql/pglite`. The fixture loads it on demand. Use `pg.db` for repositories, `pg.pgliteDb` for the Drizzle PGlite adapter, and `pg.pglite` for the underlying engine.

```js
import { createPgRepository } from "@voidmix/drizzle/pg/query";
import { assertRowCount, createTestPg } from "@voidmix/drizzle/testing/pg";
import { integer, pgTable, text } from "drizzle-orm/pg-core";

const notes = pgTable("notes", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
});

const pg = await createTestPg({
  ddl: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)",
});
try {
  const repo = createPgRepository(pg.db, notes, { idColumn: notes.id });
  await repo.insert({ id: 1, title: "Draft" });
  await assertRowCount(repo, 1);
} finally {
  await pg.close();
}
```

## Factory behavior

Both test entry points export the same helpers.

- `make` and `makeMany` build insert values in memory. `create` and `createMany` write through the supplied repository.
- `state(overrides)` derives a factory with new defaults. Derived factories share the original sequence, which starts at 1. Per-call overrides take precedence.
- `defineSeeder(fn)` wraps a setup function. Call `seeder.run(db)` to run it.
- `assertRowCount(repo, expected)` counts rows through the supplied repository view, including its filters. Await it for both dialects.

For the package's own test suite, see [development](../maintaining.md#development).
