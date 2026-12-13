# Migrations and maintenance

[Documentation](../README.md)

## Generate migrations

Install Drizzle Kit with `bun add -d drizzle-kit`. Put the config in your project root. Choose the dialect that matches your [client](clients.md) and use a separate output directory for each dialect.

```ts
// drizzle.config.ts
import { createDrizzleConfig } from "@voidmix/drizzle/kit";

export default createDrizzleConfig({
  dialect: "postgresql", // or "sqlite"
  schema: "./src/schema.ts",
  out: "./drizzle",
});
```

Run `bunx drizzle-kit generate` and review the generated SQL before applying it. The config uses the explicit `url` first, then `DATABASE_URL`, then a local default.

## PostgreSQL

The managed client takes a transaction advisory lock by default, so replicas using the same key apply migrations one at a time. Use a transaction-capable connection. Set `advisoryLock` to a string to choose a custom key.

```ts
await pg.migrate({
  migrationsFolder: "./drizzle",
  advisoryLock: true,
  verifyConnection: true,
});
```

If you already have a compatible Drizzle handle, call the standalone runner instead. Importing this entry point requires `postgres`.

```ts
import { runPgMigrations } from "@voidmix/drizzle/pg/client";

await runPgMigrations(db, { migrationsFolder: "./drizzle" });
```

## SQLite

Pass `migrationsFolder` to `createSqliteClient` to apply migrations on open, or call `sqlite.migrate("./drizzle")` explicitly.

To capture the previous schema, **leave `migrationsFolder` unset when opening the database**. Use the asynchronous runner for a pre-migration backup and a post-migration integrity check.

```ts
import { createSqliteClient, runSqliteMigrations } from "@voidmix/drizzle/sqlite/client";

const sqlite = createSqliteClient({ path: "./data/app.db" });
try {
  const result = await runSqliteMigrations(sqlite, {
    migrationsFolder: "./drizzle",
    backupBeforeMigrate: true,
    verifyIntegrity: true,
  });
  console.log(result.backupPath);
} finally {
  sqlite.close();
}
```

For file databases, `true` writes `<dbPath>.pre-migrate-<timestamp>.bak`. Pass a destination string to override the name. The migration runner skips backups for `:memory:`.

## SQLite maintenance

- `await sqlite.backupTo("./backups/app.db")` creates a portable snapshot in DELETE journal mode. Use `sqlite.verifyIntegrity()` to check the open database.
- `sqlite.stats()` reports page counts, page size, free pages, and bytes. `sqlite.checkpoint()` uses `PASSIVE` by default. Other modes are `FULL`, `RESTART`, and `TRUNCATE`.
- Schedule `sqlite.optimize()` and `sqlite.vacuum()` with blocking work in mind. The client validates checkpoint modes and PRAGMA settings at runtime.
