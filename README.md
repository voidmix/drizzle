# @voidmix/drizzle

Type-safe repositories, SQL helpers, migrations, and test fixtures for **Drizzle ORM v1**. PostgreSQL repositories are asynchronous. SQLite repositories run synchronously on the built-in `node:sqlite` driver.

[Documentation](docs/README.md) · [Entry points](docs/reference/entry-points.md) · [Upgrade notes](docs/reference/upgrading.md)

## Install

```bash
bun add @voidmix/drizzle drizzle-orm
```

The package ships as tree-shakeable ESM. It has no direct runtime dependencies. Install the peers for the features you use.

- Add `postgres` for the managed [PostgreSQL client](docs/guides/clients.md#postgresql). If you already have a Drizzle connection, use `@voidmix/drizzle/pg/query` with your existing driver.
- Add `sql-formatter` for optional [SQL formatting and slow query logs](docs/guides/debugging.md).
- Add `drizzle-kit` as a development dependency to [generate migrations](docs/guides/migrations.md).
- Add `@electric-sql/pglite` as a development dependency for [in-process PostgreSQL tests](docs/guides/testing.md).

> The core and PostgreSQL entry points target Node 22+. For the built-in SQLite client use Node 22.16+ on the 22.x line or Node 24+, or Bun 1.4+. Node 22.16 introduced [SQLite backups and array results](https://nodejs.org/download/release/v22.16.0/docs/api/sqlite.html).

## Quick start

Save this as `example.mjs` and run `node example.mjs`. It creates an in-memory SQLite database, inserts one row, and prints `First note`. The database disappears when the client closes.

```js
import { createSqliteClient } from "@voidmix/drizzle/sqlite/client";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const notes = sqliteTable("notes", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
});

const client = createSqliteClient({ path: ":memory:" });
try {
  client.raw.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
  const repo = client.repo(notes, { idColumn: notes.id });
  const note = repo.insert({ title: "First note" });
  console.log(repo.findByIdOrThrow(note.id).title);
} finally {
  client.close();
}
```

For an existing database, [connect a client](docs/guides/clients.md) and pass your Drizzle table to `client.repo()`. Use `client.db` for joins, custom projections, and relational queries.

## Repository guide

- [Read and write records](docs/guides/repositories.md) with scopes, soft deletes, optimistic locking, and many-to-many relationships.
- [Page through results and process batches](docs/guides/repositories.md#pagination-and-traversal) using a stable cursor.
- [Run transactions](docs/guides/transactions.md) and defer side effects until commit.
- [Build SQL expressions](docs/guides/sql.md) and [batch or cache reads](docs/guides/caching.md).

## Development

Run `bun install` and `bun run check`. See the [maintainer guide](docs/maintaining.md) for the source layout, test requirements, and [release workflow](docs/maintaining.md#releasing).

The npm package includes the quick start. Read the [full documentation on GitHub](https://github.com/voidmix/drizzle/tree/main/docs) for detailed guides.

## License

[MIT](LICENSE)
