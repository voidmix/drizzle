# @voidmix/drizzle

Type-safe **Drizzle ORM v1** & **Drizzle Kit** DX toolkit for **PostgreSQL** and **Node 22.16+ / Bun built-in SQLite (`node:sqlite`)**.

- **Zero runtime dependencies** (`dependencies: {}`; `type-fest` is dev-only and inlined into `.d.ts`)
- **Pure tree-shakeable ESM** (`"sideEffects": false`) — no prototype monkey-patching
- **Strict PostgreSQL + SQLite isolation** — driver-agnostic `./pg/query` and `./sqlite/query` subpaths never pull in unrelated adapters
- **Security & performance hardened** — parameterized JSON object keys, strict `CAST` type validator, whitelisted dynamic `ORDER BY`, wildcard-safe `LIKE`/`ILIKE`, FTS5 escaping, zero-`RETURNING` affected row counts, and single-chunk fast paths

## Subpath Exports

| Entrypoint                        | Runtime Driver Dependency                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voidmix/drizzle`                | `drizzle-orm` only                          | Core errors (`normalizeDbError`, `isDbErrorCode`, `DbNotFoundError`, `orThrow`), `withDbRetry`, cursor/offset pagination, `extractAffectedRowCount`, plus all `@voidmix/drizzle/sql` exports                                                                                                                                                                                                                                                                           |
| `@voidmix/drizzle/sql`            | `drizzle-orm` only                          | SQL expressions (`caseWhen`, `coalesce`, `nullif`, `escapeLikePattern`, `contains`, `startsWith`, `endsWith`, `increment`, `decrement`, string/math/timestamp/literal/nest), `omitColumns`, `pickColumns`, `conflictUpdateColumns`, `buildKeysetCursor`, `resolveOrderBy`, `toSql`, `whereAll`, `whereAny`, `extractAffectedRowCount`                                                                                                                                  |
| `@voidmix/drizzle/cache`          | **none** (zero runtime imports)             | Request-scoped N+1 batching (`createBatchLoader`, `createByIdLoader`) and explicit opt-in caching (`CacheStore`, `createMemoryCache` LRU+TTL+tags, `cachedQuery` with singleflight & tx `bypass`, `invalidateTags`, `createNamespacedCache`)                                                                                                                                                                                                                           |
| `@voidmix/drizzle/pg/query`       | `drizzle-orm` only                          | **Driver-agnostic PostgreSQL** facade (`enhancePg`), functions (`pgCast`, `pgConcat`, `pgIContains`, `pgIStartsWith`, `pgIEndsWith`, `pgJsonbContains`, `pgJsonbHasKey`, `pgRowToJson`, `pgJsonObject`, `pgJsonAgg`, `pgJsonbAgg`, `pgUuidV7`), bulk queries & advisory locks (`pgWithAdvisoryLock`, `pgTryWithAdvisoryLock`), and `createPgRepository` — works with `postgres.js`, PGlite, `pg`, Neon, Hyperdrive, or Bun SQL with **no `postgres` install required** |
| `@voidmix/drizzle/pg/client`      | `drizzle-orm`, `postgres`                   | `createPgClient` (`postgres.js` pool + `.repo()` + Drizzle v1 `relations` / `logger` / `drizzleConfig` passthrough, advisory-locked `migrate()`, `healthCheck()`, retryable `transaction()`, graceful `close()`) + `runPgMigrations`                                                                                                                                                                                                                                   |
| `@voidmix/drizzle/pg`             | `drizzle-orm`, `postgres`                   | Convenience barrel re-exporting both `./pg/query` and `./pg/client`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `@voidmix/drizzle/sqlite/query`   | `drizzle-orm` only                          | **Driver-agnostic SQLite** facade (`enhanceSqlite`), functions (`sqliteCast`, `sqliteConcat`, `sqliteInstr`, auto-parsed `sqliteJsonObject` & `sqliteJsonAgg`), sync bulk queries, and `createSqliteRepository` — zero `node:sqlite` or `node:fs` import                                                                                                                                                                                                               |
| `@voidmix/drizzle/sqlite/client`  | `drizzle-orm`, built-in `node:sqlite`       | `createSqliteClient` (`.repo()`, optional startup `migrationsFolder`, `healthCheck()`, auto WAL / `foreign_keys` / `busy_timeout` / `temp_store = MEMORY` / optional `cacheSizeKb`, nested savepoint `transaction()`, Drizzle v1 `relations` passthrough, portable single-file `backupTo()`, `verifyIntegrity()`), `runSqliteMigrations` (with `backupBeforeMigrate`), `formatFtsMatchQuery`                                                                           |
| `@voidmix/drizzle/sqlite`         | `drizzle-orm`, built-in `node:sqlite`       | Convenience barrel re-exporting both `./sqlite/query` and `./sqlite/client`                                                                                                                                                                                                                                                                                                                                                                                            |
| `@voidmix/drizzle/kit`            | `drizzle-kit`                               | Standardized `createDrizzleConfig()` (`postgresql` \| `sqlite` only)                                                                                                                                                                                                                                                                                                                                                                                                   |
| `@voidmix/drizzle/testing/pg`     | lazy `@electric-sql/pglite`                 | Zero-Docker `createTestPg()` with `relations` support (dynamically imports PGlite; never imports `node:sqlite`)                                                                                                                                                                                                                                                                                                                                                        |
| `@voidmix/drizzle/testing/sqlite` | built-in `node:sqlite`                      | Fast `:memory:` `createTestSqlite()` with `relations` support (never imports `@electric-sql/pglite`)                                                                                                                                                                                                                                                                                                                                                                   |
| `@voidmix/drizzle/testing`        | lazy `@electric-sql/pglite` / `node:sqlite` | Convenience barrel exporting both `createTestPg` and `createTestSqlite`                                                                                                                                                                                                                                                                                                                                                                                                |

## Install

```bash
bun add @voidmix/drizzle drizzle-orm
# Optional drivers & tooling (install only what you use):
bun add postgres                      # for @voidmix/drizzle/pg/client (or /pg)
bun add -d drizzle-kit                # for @voidmix/drizzle/kit
bun add -d @electric-sql/pglite       # for @voidmix/drizzle/testing/pg
```

> The core and PostgreSQL entrypoints target Node 22+. For the built-in SQLite client use Node 22.16+ on the 22.x line or Node 24+, or Bun 1.4+. Node 22.16 introduced [SQLite backups and array results](https://nodejs.org/download/release/v22.16.0/docs/api/sqlite.html).

## Quick Start

### 1. PostgreSQL Client & Extensible Repository (`@voidmix/drizzle/pg`)

```ts
import { isDbErrorCode, isNotFoundError } from "@voidmix/drizzle";
import { createPgClient, createPgRepository } from "@voidmix/drizzle/pg";
import { defineRelations, eq, gt } from "drizzle-orm";

const relations = defineRelations({ users, projects }, (r) => ({
  users: {
    projects: r.many.projects({ from: r.users.id, to: r.projects.userId }),
  },
}));

const pg = createPgClient({
  url: process.env.DATABASE_URL!,
  relations,
});

const usersRepo = createPgRepository(pg.db, users, {
  idColumn: users.id,
  createdAtColumn: users.createdAt, // auto-stamped on insert, preserved on upsert
  updatedAtColumn: users.updatedAt, // auto-stamped on insert/update/upsert
  deletedAtColumn: users.deletedAt, // opt-in soft delete filtering
})
  .extend((base) => ({
    findByEmail(email: string) {
      return base.findOne(eq(users.email, email));
    },
  }))
  .extend((base) => ({
    async requireByEmail(email: string) {
      const user = await base.findByEmail(email);
      if (!user) throw new Error(`User ${email} not found`);
      return user;
    },
  }));

// Transaction-bound repo preserving all chained `.extend()` methods
await pg.transaction(async (tx) => {
  const txUsers = usersRepo.withTx(tx);
  await txUsers.insert(newUser);
  const loaded = await txUsers.requireByEmail(newUser.email);
});

// Multi-column lexicographic keyset cursor pagination
const page = await usersRepo.cursorPaginate({
  orderBy: [
    { key: "createdAt", column: users.createdAt, direction: "desc" },
    { key: "id", column: users.id, direction: "asc" },
  ],
  cursor: req.cursor,
  limit: 25,
});

// High-throughput bulk ops (single chunk skips extra BEGIN/COMMIT; returning: false avoids row serialization)
await usersRepo.batchInsert(rows, { chunkSize: 500, onConflictDoNothing: true });
const affected = await usersRepo.upsert(rows, { returning: false });
await usersRepo.updateMany({ where: gt(users.score, 100), set: { tier: "pro" } });

// Soft delete & restore
await usersRepo.softDeleteById("u_1");
await usersRepo.findById("u_1", { includeDeleted: true });
await usersRepo.restoreById("u_1");

// Typed NotFound & normalized DB constraint errors
try {
  await usersRepo.findByIdOrThrow("u_missing");
} catch (err) {
  if (isNotFoundError(err)) {
    // 404 Not Found
  } else if (isDbErrorCode(err, "UNIQUE_VIOLATION")) {
    // 409 Conflict
  }
}

// Full Drizzle v1 relational queries via `relations` passthrough
const userWithProjects = await pg.db.query.users.findFirst({
  where: { id: "u_1" },
  with: { projects: true },
});

await pg.close();
```

### 2. Driver-Agnostic PostgreSQL (`@voidmix/drizzle/pg/query`)

Using **Neon**, **node-postgres (`pg`)**, **PGlite**, **Cloudflare Hyperdrive**, or **Bun SQL** without installing `postgres`? Import directly from `@voidmix/drizzle/pg/query`:

```ts
import { createPgRepository, pgCursorPaginate } from "@voidmix/drizzle/pg/query";

const repo = createPgRepository(myDrizzlePgDb, users, { idColumn: users.id });
```

### 3. SQL Expressions, Safe Search & Whitelisted Sorting (`@voidmix/drizzle/sql`)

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

// Whitelisted dynamic ORDER BY (blocks untrusted sort column injection)
const orderBy = resolveOrderBy(
  { createdAt: users.createdAt, score: users.score, email: users.email },
  req.query.sort, // e.g. "-score" | "email:asc" | [{ field: "score", direction: "desc" }]
  { fallback: asc(users.id) },
);

// Safe wildcard-escaped ILIKE search + omit sensitive columns + typed CASE
const query = pg.db
  .select({
    ...omitColumns(users, ["passwordHash"]),
    scoreText: pgCast<string>(users.score, "text"),
    tier: caseWhen([{ when: eq(users.role, "admin"), value: "staff" }], "member"),
  })
  .from(users)
  .where(pgIContains(users.email, req.query.q)) // escapes %, _, \
  .orderBy(...orderBy);

// Inspect compiled SQL & bound params for debugging/tests
const { sql: sqlText, params } = toSql(query);

// Atomic counter updates
await pg.db
  .update(users)
  .set({ score: increment(users.score, 10), credits: decrement(users.credits, 1) })
  .where(eq(users.id, "u_1"));

// Typed JSON object & array aggregation (field types inferred automatically)
const grouped = await pg.db
  .select({
    userId: projects.userId,
    items: pgJsonAgg(pgJsonObject({ id: projects.id, title: projects.title })),
  })
  .from(projects)
  .groupBy(projects.userId);
```

### 4. Node 22+ / Bun Built-in SQLite (`@voidmix/drizzle/sqlite`)

```ts
import {
  createSqliteClient,
  createSqliteRepository,
  formatFtsMatchQuery,
} from "@voidmix/drizzle/sqlite";

const sqlite = createSqliteClient({
  path: "./data/app.db",
  tempStoreMemory: true, // PRAGMA temp_store = MEMORY (default: true)
  cacheSizeKb: 64_000, // ~64 MB page cache
});
sqlite.migrate("./drizzle");

const notesRepo = createSqliteRepository(sqlite, notes, {
  idColumn: notes.id,
  createdAtColumn: notes.createdAt,
  updatedAtColumn: notes.updatedAt,
  deletedAtColumn: notes.deletedAt,
});

notesRepo.inTransaction((txRepo) => {
  txRepo.batchInsert(rows);
  txRepo.upsert(rows, { returning: false });
});

// Portable single-file hot backup (normalized to DELETE journal mode for readOnly portability)
await sqlite.backupTo("./backups/app-hot.db");

// Safe FTS5 query via raw DatabaseSync escape hatch
const safeFts = formatFtsMatchQuery("user-input: foo", { prefix: true });
sqlite.close();
```

### 5. Migrations & Drizzle Kit (`@voidmix/drizzle/kit`, `/pg`, `/sqlite`)

```ts
// drizzle.config.ts
import { createDrizzleConfig } from "@voidmix/drizzle/kit";

export default createDrizzleConfig({
  dialect: "postgresql", // or "sqlite"
  schema: "./src/schema.ts",
  out: "./drizzle",
});
```

```ts
// PostgreSQL: advisory-locked migrations (safe for single-instance startup OR multi-replica deploys)
import { runPgMigrations } from "@voidmix/drizzle/pg";

await pg.migrate({
  migrationsFolder: "./drizzle",
  advisoryLock: true, // default: true (or pass a custom lock key string)
  verifyConnection: true,
});
// Or standalone (also works with PGlite / Neon WebSockets / node-postgres handles):
await runPgMigrations(pg.db, { migrationsFolder: "./drizzle" });

// SQLite: auto-migrate on open, or hot-backup before migrating
import { createSqliteClient, runSqliteMigrations } from "@voidmix/drizzle/sqlite";

// Leave migrationsFolder unset at startup when the backup must capture the previous schema.
const sqlite = createSqliteClient({ path: "./data/app.db" });
await runSqliteMigrations(sqlite, {
  migrationsFolder: "./drizzle",
  backupBeforeMigrate: true, // writes `<dbPath>.pre-migrate-<ts>.bak` before DDL
  verifyIntegrity: true,
});
```

### 6. Request-Scoped Batching & Explicit Query Cache (`@voidmix/drizzle/cache`)

```ts
import {
  cachedQuery,
  createByIdLoader,
  createMemoryCache,
  invalidateTags,
} from "@voidmix/drizzle/cache";

// A. Per-request N+1 batching & deduplication (zero cross-request staleness)
const userLoader = createByIdLoader(usersRepo.findByIds, "id");
const [u1, u2] = await Promise.all([userLoader.load("u_1"), userLoader.load("u_2")]);

// B. Explicit opt-in read-through cache (pluggable CacheStore: Memory LRU / Redis / KV)
const cache = createMemoryCache({ maxEntries: 1000, defaultTtlMs: 30_000 });
const config = await cachedQuery(
  cache,
  { key: "org:acme:settings", tags: ["org:acme"], ttlMs: 60_000, bypass: inTransaction },
  () => settingsRepo.findById("acme"),
);
await invalidateTags(cache, ["org:acme"]);
```

### 7. Zero-Docker Testing (`@voidmix/drizzle/testing`)

```ts
import { createTestPg } from "@voidmix/drizzle/testing/pg";
import { createTestSqlite } from "@voidmix/drizzle/testing/sqlite";

const pg = await createTestPg({ migrationsFolder: "./drizzle", relations });
const sqlite = createTestSqlite({ ddl: "CREATE TABLE ...", relations });
```

## Security & Performance Highlights

- **Parameterized by default**: `pgJsonObject` / `sqliteJsonObject` bind keys as parameters (zero `sql.raw` interpolation); `pgCast` / `sqliteCast` validate type syntax & reject SQL clause keywords; `createSqliteClient` whitelists `PRAGMA` values at runtime.
- **Safe dynamic queries**: `resolveOrderBy` strictly whitelists sortable columns via `Object.hasOwn`; `buildKeysetCursor` ignores inherited prototype keys; `contains` / `startsWith` / `endsWith` / `pgIContains` escape `%`, `_`, `\`; `formatFtsMatchQuery` neutralizes FTS5 operators.
- **Minimal round-trips & memory**: single-chunk `batchInsert` / `upsert` / `deleteByIds` skip redundant `BEGIN`/`COMMIT` RTTs; non-returning `updateMany` / `deleteByIds` / `deleteWhere` / `deleteById` read driver-native affected counts (`O(1)` wire & memory); `findManyAndCount` short-circuits `COUNT(*)` when `offset === 0 && items.length < limit`; `repo.findMany()` runs only the `SELECT` query.

## Behavior to check when upgrading to 0.3.2

- SQLite transaction callbacks must finish synchronously. Native async functions are rejected before invocation. Returning a thenable rolls back the transaction but cannot cancel work already scheduled by a callback.
- PostgreSQL migrations acquire a transaction advisory lock on the migration connection, including with a single-connection pool. The legacy third pool argument remains accepted. Use a transaction-capable driver for locked migrations. `pg.transaction()` retries serialization failures and deadlocks by default. Supply `shouldRetry` only when other errors are safe to replay.
- `updateMany` and `deleteWhere` require an explicit SQL condition. To intentionally affect all rows, use `` sql`1 = 1` ``. Update values are checked against the table columns and can include SQL expressions.
- Repository upserts preserve the configured ID, creation time and soft-delete marker on conflict. `excludeFromUpdate` adds to those exclusions. Use `restoreById` to restore a record. Database-generated columns are omitted from conflict updates. Other omitted columns still take their insert defaults. When a conflict does nothing, `upsertOne` reads the existing record by the conflict columns. Supply their values for this fallback.
- Finish each keyset order with a unique tie-breaker. Pagination follows the database's default NULL ordering. The PG paginator preserves fractional timestamp precision in its cursor while returning normal Drizzle rows. Restart pagination if a cursor from an older version already lost precision.
- SQLite repositories use ISO strings for TEXT timestamps, epoch milliseconds for plain INTEGER columns, and Drizzle's seconds or milliseconds conversion for `timestamp` and `timestamp_ms`. An explicit `undefined` receives the automatic timestamp. An explicit `null` is preserved.
- Cache namespaces now encode each segment separately. Names containing special characters (including a trailing colon) and nested namespaces use new keys. Evict old entries from persistent stores when upgrading to avoid serving stale keys. Clearing a namespace also clears its descendants.
- Batch loaders compare keys by identity unless you supply `cacheKeyFn`. Use `maxConcurrentBatches` to limit parallel calls. Namespaced `clear()` requires tag support. Await `invalidateTags` after commit to detach pending reads in this process. Shared caches across processes require backend coordination for equivalent guarantees.

## Development

```bash
bun install
bun run check   # lint, format, types, build, Bun tests, Node integration tests and publint
```

The PostgreSQL integration test starts a disposable cluster on a private Unix socket. It skips locally when `initdb` or `pg_ctl` is unavailable, on Windows or when running as root.

## Releasing

Preview the target with `bun run release current --dry-run` or `bun run release patch --dry-run`. A preview only resolves the version and checks local tag availability. It does not push or query npm.

From a clean `main` checkout, choose one command. **Each command below pushes to origin and starts publishing.**

- `bun run release current` tags the committed version in `package.json`. Use this when the version was already updated in the changeset.
- `bun run release patch`, `minor`, or `major` increments the committed version. An explicit version such as `bun run release 1.0.0-rc.1` also works.

The script checks the candidate version, commits a version change if needed, then pushes the branch and tag atomically. If the push fails, inspect the local tag and remote branch before retrying the push.

The Publish workflow checks the exact tag and its ancestry on `main`. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for `publish.yml` and the `npm` environment. Stable releases use the default npm channel. Prereleases use `next` and are marked as prereleases on GitHub. Retry a failed workflow using the original tag. If npm already has that version from the same commit, the workflow skips publishing and can finish creating the GitHub Release.

## License

MIT
