# Entry points and peer dependencies

[Documentation](../README.md)

The package exposes 14 ESM entry points. Install `drizzle-orm` v1 as a peer. The tables list additional runtime requirements for each import. Prefer a `/query` entry point when your application manages its own driver.

## Shared utilities

| Import                   | Runtime imports | Use                                                                                          |
| ------------------------ | --------------- | -------------------------------------------------------------------------------------------- |
| `@voidmix/drizzle`       | `drizzle-orm`   | Errors, retries, monitoring, pruning, pagination, and all shared SQL helpers                 |
| `@voidmix/drizzle/sql`   | `drizzle-orm`   | [Expressions](../guides/sql.md), column selection, sorting, cursors, and affected row counts |
| `@voidmix/drizzle/debug` | `sql-formatter` | [SQL formatting, statement timings, and slow query logs](../guides/debugging.md)             |
| `@voidmix/drizzle/cache` | None            | [Batch loaders and query caches](../guides/caching.md)                                       |
| `@voidmix/drizzle/kit`   | `drizzle-kit`   | [Migration configuration](../guides/migrations.md)                                           |

The root also exports `orThrow`, `normalizeDbError`, `withDbRetry`, `createDbMonitor`, and `definePruner`. Shared SQL helpers include `caseWhen`, `coalesce`, `nullif`, `escapeLikePattern`, `conflictUpdateColumns`, `extractAffectedRowCount`, and `toSql`.

## PostgreSQL

| Import                       | Extra requirement | Use                                                                              |
| ---------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| `@voidmix/drizzle/pg/query`  | None              | `enhancePg`, `createPgRepository`, `createPgPivot`, SQL, bulk queries, and locks |
| `@voidmix/drizzle/pg/client` | `postgres`        | `createPgClient` and `runPgMigrations`                                           |
| `@voidmix/drizzle/pg`        | `postgres`        | Both PostgreSQL entry points                                                     |

See [PostgreSQL clients](../guides/clients.md#postgresql) for connection setup and [transactions](../guides/transactions.md#postgresql) for lock behavior. The query entry also includes `pgCursorPaginate`, `pgConcat`, `pgRowToJson`, `pgJsonbAgg`, and `pgUuidV7`.

## SQLite

| Import                           | Extra requirement      | Use                                                                                               |
| -------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------- |
| `@voidmix/drizzle/sqlite/query`  | None                   | `enhanceSqlite`, `createSqliteRepository`, `createSqlitePivot`, SQL, and synchronous bulk queries |
| `@voidmix/drizzle/sqlite/client` | Built-in `node:sqlite` | `createSqliteClient`, `runSqliteMigrations`, and `formatFtsMatchQuery`                            |
| `@voidmix/drizzle/sqlite`        | Built-in `node:sqlite` | Both SQLite entry points                                                                          |

See [SQLite clients](../guides/clients.md#sqlite) for configuration. The query entry also includes `sqliteConcat`, `sqliteInstr`, and `formatFtsMatchQuery`.

## Test fixtures

| Import                            | Extra requirement                          | Use                |
| --------------------------------- | ------------------------------------------ | ------------------ |
| `@voidmix/drizzle/testing/pg`     | `@electric-sql/pglite` loaded on demand    | `createTestPg`     |
| `@voidmix/drizzle/testing/sqlite` | Built-in `node:sqlite`                     | `createTestSqlite` |
| `@voidmix/drizzle/testing`        | Built-in `node:sqlite` and optional PGlite | Both fixtures      |

All three export [factories, seeders, and row assertions](../guides/testing.md#factory-behavior). Import `/testing/pg` directly in environments without `node:sqlite`.
