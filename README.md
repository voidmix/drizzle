# @voidmix/drizzle

Type-safe **Drizzle ORM v1** & **Drizzle Kit** DX toolkit for **PostgreSQL (`postgres.js`)** and **Node 24 built-in SQLite (`node:sqlite`)** — with unified error normalization, cursor/offset pagination, transient retry, hot SQLite backups, FTS5 query escaping, and zero-Docker **PGlite / `:memory:`** test fixtures.

## Subpath Exports

| Entrypoint                 | Purpose                                                                                                                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voidmix/drizzle`         | Dialect-agnostic helpers: `normalizeDbError`, `isDbErrorCode`, `withDbRetry`, cursor & offset pagination (`encodeCursor`, `buildCursorPage`, `buildOffsetPage`), `firstOrNull`, `assertSingleRow`                                                           |
| `@voidmix/drizzle/pg`      | `createPgClient` (`postgres.js` + `drizzle-orm/postgres-js`), controlled `migrate()`, `healthCheck()`, retryable `transaction()`, graceful `close()`                                                                                                        |
| `@voidmix/drizzle/sqlite`  | `createSqliteClient` (Node 24 `node:sqlite` + `drizzle-orm/node-sqlite`, auto WAL / `foreign_keys` / `busy_timeout`), nested savepoint `transaction()`, online `backupTo()`, `verifyIntegrity()`, `raw: DatabaseSync` escape hatch, `formatFtsMatchQuery()` |
| `@voidmix/drizzle/kit`     | Standardized `createDrizzleConfig()` helper for `drizzle.config.ts`                                                                                                                                                                                         |
| `@voidmix/drizzle/testing` | Zero-Docker `createTestPg()` (`@electric-sql/pglite`) and `createTestSqlite()` (`:memory:` `node:sqlite`)                                                                                                                                                   |

## Install

```bash
pnpm add @voidmix/drizzle drizzle-orm
# Pick the drivers you use:
pnpm add postgres                      # for @voidmix/drizzle/pg
pnpm add -D drizzle-kit                # for @voidmix/drizzle/kit
pnpm add -D @electric-sql/pglite       # for @voidmix/drizzle/testing (PG)
```

## Quick Start

### PostgreSQL (`@voidmix/drizzle/pg`)

```ts
import { createPgClient } from "@voidmix/drizzle/pg";
import { isDbErrorCode } from "@voidmix/drizzle";

const pg = createPgClient({ url: process.env.DATABASE_URL! });
await pg.healthCheck();

try {
  await pg.transaction(async (tx) => {
    // Drizzle v1 queries with automatic retry on 40001 / 40P01
  });
} catch (err) {
  if (isDbErrorCode(err, "UNIQUE_VIOLATION")) {
    // Handle duplicate cleanly
  }
}

await pg.close();
```

### Node 24 Built-in SQLite (`@voidmix/drizzle/sqlite`)

```ts
import { createSqliteClient, formatFtsMatchQuery } from "@voidmix/drizzle/sqlite";

const sqlite = createSqliteClient({ path: "./data/app.db" });
sqlite.migrate("./drizzle");

// Online hot backup (Node 24 node:sqlite backup())
await sqlite.backupTo("./backups/app-hot.db");

// Safe FTS5 query via raw DatabaseSync escape hatch
const q = formatFtsMatchQuery("user-input: foo", { prefix: true });
sqlite.close();
```

### Drizzle Kit (`@voidmix/drizzle/kit`)

```ts
// drizzle.config.ts
import { createDrizzleConfig } from "@voidmix/drizzle/kit";

export default createDrizzleConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
```

### Zero-Docker Testing (`@voidmix/drizzle/testing`)

```ts
import { createTestPg, createTestSqlite } from "@voidmix/drizzle/testing";

const pg = await createTestPg({ migrationsFolder: "./drizzle" });
const sqlite = createTestSqlite({ ddl: "CREATE TABLE ..." });
```

## Development

```bash
pnpm install
pnpm check
```

## License

MIT
