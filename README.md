# @voidmix/drizzle

Type-safe **Drizzle ORM v1** & **Drizzle Kit** DX toolkit for **PostgreSQL (`postgres.js`)** and **Node 24 built-in SQLite (`node:sqlite`)** — with unified error normalization, SQL expression & column helpers, safe chunked batch insert/upsert, JSON aggregation, lightweight typed repositories, cursor/offset pagination, transient retry, hot SQLite backups, FTS5 query escaping, and zero-Docker **PGlite / `:memory:`** test fixtures.

> Pure functions & tree-shakeable ESM (`"sideEffects": false`) — no prototype monkey-patching.

## Subpath Exports

| Entrypoint                 | Purpose                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@voidmix/drizzle`         | Dialect-agnostic helpers: `normalizeDbError`, `isDbErrorCode`, `withDbRetry`, cursor & offset pagination (`encodeCursor`, `buildCursorPage`, `buildOffsetPage`), `firstOrNull`, `assertSingleRow`, `omitColumns`, `pickColumns`, `conflictUpdateColumns`, `caseWhen`, `coalesce`, `lower`, `upper`, `whereAll`, `whereAny`, `chunkArray`, `computeSafeBatchSize`               |
| `@voidmix/drizzle/pg`      | `createPgClient` (`postgres.js` + `drizzle-orm/postgres-js`), `pgCountRows`, `pgExistsRow`, `pgFindManyAndCount`, `pgBatchInsert`, `pgUpsert`, `pgJsonObject`, `pgJsonAgg`, `createPgRepository`                                                                                                                                                                               |
| `@voidmix/drizzle/sqlite`  | `createSqliteClient` (Node 24 `node:sqlite` + `drizzle-orm/node-sqlite`, auto WAL / `foreign_keys` / `busy_timeout`), nested savepoints, online `backupTo()`, `verifyIntegrity()`, `formatFtsMatchQuery()`, `sqliteCountRows`, `sqliteExistsRow`, `sqliteFindManyAndCount`, `sqliteBatchInsert`, `sqliteUpsert`, `sqliteJsonObject`, `sqliteJsonAgg`, `createSqliteRepository` |
| `@voidmix/drizzle/kit`     | Standardized `createDrizzleConfig()` helper for `drizzle.config.ts`                                                                                                                                                                                                                                                                                                            |
| `@voidmix/drizzle/testing` | Zero-Docker `createTestPg()` (`@electric-sql/pglite`) and `createTestSqlite()` (`:memory:` `node:sqlite`)                                                                                                                                                                                                                                                                      |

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
import { asc, eq } from "drizzle-orm";
import { isDbErrorCode, omitColumns, caseWhen } from "@voidmix/drizzle";
import { createPgClient, createPgRepository, pgJsonAgg, pgJsonObject } from "@voidmix/drizzle/pg";

const pg = createPgClient({ url: process.env.DATABASE_URL! });
await pg.healthCheck();

const usersRepo = createPgRepository(pg.db, users, { idColumn: users.id });

// Safe chunked batch insert & bulk upsert
await usersRepo.batchInsert(rows, { chunkSize: 500, onConflictDoNothing: true });
await usersRepo.upsert(rows);

// Offset pagination with total count
const page = await usersRepo.paginate({
  page: 1,
  pageSize: 25,
  orderBy: asc(users.createdAt),
});

// Omit sensitive columns + typed CASE expression
const safeUsers = await pg.db
  .select({
    ...omitColumns(users, ["passwordHash"]),
    tier: caseWhen([{ when: eq(users.role, "admin"), value: "staff" }], "member"),
  })
  .from(users);

// JSON object & array aggregation
const grouped = await pg.db
  .select({
    accountId: projects.accountId,
    items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
  })
  .from(projects)
  .groupBy(projects.accountId);

try {
  await pg.transaction(async (tx) => {
    // Automatic retry on PostgreSQL 40001 / 40P01 serialization/deadlock conflicts
  });
} catch (err) {
  if (isDbErrorCode(err, "UNIQUE_VIOLATION")) {
    // Handle duplicate cleanly across PostgreSQL & SQLite
  }
}

await pg.close();
```

### Node 24 Built-in SQLite (`@voidmix/drizzle/sqlite`)

```ts
import {
  createSqliteClient,
  createSqliteRepository,
  formatFtsMatchQuery,
} from "@voidmix/drizzle/sqlite";

const sqlite = createSqliteClient({ path: "./data/app.db" });
sqlite.migrate("./drizzle");

const notesRepo = createSqliteRepository(sqlite, notes, { idColumn: notes.id });
notesRepo.batchInsert(rows);
notesRepo.upsert(rows);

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
