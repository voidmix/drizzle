# @voidmix/drizzle

Type-safe **Drizzle ORM v1** & **Drizzle Kit** DX toolkit for **PostgreSQL (`postgres.js`)** and **Node 24 / Bun built-in SQLite (`node:sqlite`)** — with unified error normalization, typed `DbNotFoundError` / `orThrow`, SQL expression & column helpers, multi-column keyset cursor pagination, safe chunked batch insert/upsert/update/delete, JSON aggregation, extensible transaction-aware repositories (with opt-in `updatedAt` & soft deletes), hot SQLite backups, FTS5 query escaping, and zero-Docker **PGlite / `:memory:`** test fixtures.

> Pure functions & tree-shakeable ESM (`"sideEffects": false`) — zero prototype monkey-patching.

## Subpath Exports

| Entrypoint                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voidmix/drizzle`         | Dialect-agnostic helpers: `normalizeDbError`, `isDbErrorCode`, `DbNotFoundError`, `isNotFoundError`, `orThrow`, `withDbRetry`, `buildKeysetCursor`, `extractKeysetCursor`, `encodeCursor`, `decodeCursor`, `buildCursorPage`, `buildOffsetPage`, `omitColumns`, `pickColumns`, `conflictUpdateColumns`, `caseWhen`, `coalesce`, `nullif`, `lower`, `upper`, `trim`, `substring`, `length`, `concatWithSeparator`, `abs`, `ceil`, `floor`, `round`, `mod`, `power`, `sqrt`, `currentTimestamp`, `currentDate`, `currentTime`, `literal`, `nest`, `whereAll`, `whereAny`, `toSql`, `chunkArray`, `computeSafeBatchSize` |
| `@voidmix/drizzle/pg`      | `createPgClient`, `createPgRepository` (`withTx`, `extend`, `orThrow`, `cursorPaginate`, `updateMany`, `findByIds`, `deleteByIds`, opt-in `updatedAtColumn` & `deletedAtColumn` soft delete), `pgCountRows`, `pgExistsRow`, `pgFindByIds`, `pgFindManyAndCount`, `pgCursorPaginate`, `pgBatchInsert`, `pgUpsert`, `pgUpdateMany`, `pgDeleteByIds`, `pgDeleteWhere`, `pgCast`, `pgConcat`, `pgRowToJson`, `pgJsonObject`, `pgJsonAgg`, `pgJsonbAgg`, `pgUuidV7`                                                                                                                                                        |
| `@voidmix/drizzle/sqlite`  | `createSqliteClient` (`node:sqlite`, auto WAL / `foreign_keys` / `busy_timeout`, nested savepoints, portable single-file `backupTo()`, `verifyIntegrity()`, `formatFtsMatchQuery()`), `createSqliteRepository` (full sync parity), `sqliteCountRows`, `sqliteExistsRow`, `sqliteFindByIds`, `sqliteFindManyAndCount`, `sqliteCursorPaginate`, `sqliteBatchInsert`, `sqliteUpsert`, `sqliteUpdateMany`, `sqliteDeleteByIds`, `sqliteDeleteWhere`, `sqliteCast`, `sqliteConcat`, `sqliteInstr`, `sqliteJsonObject`, `sqliteJsonAgg`                                                                                     |
| `@voidmix/drizzle/kit`     | Standardized `createDrizzleConfig()` helper for `drizzle.config.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `@voidmix/drizzle/testing` | Zero-Docker `createTestPg()` (`@electric-sql/pglite`) and `createTestSqlite()` (`:memory:` `node:sqlite`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Install

```bash
bun add @voidmix/drizzle drizzle-orm
# Pick the drivers you use:
bun add postgres                      # for @voidmix/drizzle/pg
bun add -d drizzle-kit                # for @voidmix/drizzle/kit
bun add -d @electric-sql/pglite       # for @voidmix/drizzle/testing (PG)
```

## Quick Start

### PostgreSQL Repository (`@voidmix/drizzle/pg`)

```ts
import { eq, gt } from "drizzle-orm";
import { isDbErrorCode, isNotFoundError, omitColumns, caseWhen } from "@voidmix/drizzle";
import { createPgClient, createPgRepository, pgJsonAgg, pgJsonObject } from "@voidmix/drizzle/pg";

const pg = createPgClient({ url: process.env.DATABASE_URL! });

const usersRepo = createPgRepository(pg.db, users, {
  idColumn: users.id,
  updatedAtColumn: users.updatedAt,
  deletedAtColumn: users.deletedAt,
}).extend((base) => ({
  findByEmail(email: string) {
    return base.findOne(eq(users.email, email));
  },
}));

// Transaction-bound repo preserving extended domain methods
await pg.transaction(async (tx) => {
  const txUsers = usersRepo.withTx(tx);
  await txUsers.insert(newUser);
  const loaded = await txUsers.findByEmail(newUser.email);
});

// Multi-column keyset cursor pagination
const page = await usersRepo.cursorPaginate({
  orderBy: [
    { key: "createdAt", column: users.createdAt, direction: "desc" },
    { key: "id", column: users.id, direction: "asc" },
  ],
  cursor: req.cursor,
  limit: 25,
});

// Bulk ops & soft delete
await usersRepo.batchInsert(rows, { chunkSize: 500, onConflictDoNothing: true });
await usersRepo.upsert(rows);
await usersRepo.updateMany({ where: gt(users.score, 100), set: { tier: "pro" }, returning: true });
await usersRepo.softDeleteById("u_1");
await usersRepo.restoreById("u_1");

// OrThrow assertions -> map cleanly to HTTP 404
try {
  const user = await usersRepo.findByIdOrThrow("u_missing");
} catch (err) {
  if (isNotFoundError(err)) {
    // 404 Not Found
  } else if (isDbErrorCode(err, "UNIQUE_VIOLATION")) {
    // 409 Conflict
  }
}

// Omit sensitive columns + typed CASE expression + JSON aggregation
const safeUsers = await pg.db
  .select({
    ...omitColumns(users, ["passwordHash"]),
    tier: caseWhen([{ when: eq(users.role, "admin"), value: "staff" }], "member"),
  })
  .from(users);

const grouped = await pg.db
  .select({
    accountId: projects.accountId,
    items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
  })
  .from(projects)
  .groupBy(projects.accountId);

await pg.close();
```

### SQLite (`@voidmix/drizzle/sqlite`)

```ts
import {
  createSqliteClient,
  createSqliteRepository,
  formatFtsMatchQuery,
} from "@voidmix/drizzle/sqlite";

const sqlite = createSqliteClient({ path: "./data/app.db" });
sqlite.migrate("./drizzle");

const notesRepo = createSqliteRepository(sqlite, notes, {
  idColumn: notes.id,
  updatedAtColumn: notes.updatedAt,
  deletedAtColumn: notes.deletedAt,
});

notesRepo.inTransaction((txRepo) => {
  txRepo.batchInsert(rows);
  txRepo.upsert(rows);
});

// Portable single-file hot backup (readable in readOnly mode on Node & Bun)
await sqlite.backupTo("./backups/app-hot.db");

// Safe FTS5 query via raw DatabaseSync escape hatch
const q = formatFtsMatchQuery("user-input: foo", { prefix: true });
sqlite.close();
```

### Drizzle Kit (`@voidmix/drizzle/kit`)

```ts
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
bun install
bun run check
```

## License

MIT
