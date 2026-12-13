# SQL formatting and slow query logs

[Documentation](../README.md) · [Clients](clients.md)

Install `sql-formatter` with `bun add sql-formatter@^15.10.0` wherever you import `@voidmix/drizzle/debug`. The other entry points work without it.

## Enable debugging per client

Load the module conditionally to keep the formatter out of normal startup. With `DB_DEBUG` unset, the client passes the original driver to Drizzle. There are no debug timers, wrappers, or logging checks on individual queries.

```ts
import { createPgClient } from "@voidmix/drizzle/pg/client";

const debug =
  process.env.DB_DEBUG === "1"
    ? (await import("@voidmix/drizzle/debug")).createQueryDebugger({ slowThresholdMs: 100 })
    : undefined;

const pg = createPgClient({ url: process.env.DATABASE_URL!, debug });
```

SQLite uses the same option and keeps synchronous return values. This example prints every statement during local development.

```ts
import { createQueryDebugger } from "@voidmix/drizzle/debug";
import { createSqliteClient } from "@voidmix/drizzle/sqlite/client";

const client = createSqliteClient({
  path: ":memory:",
  debug: createQueryDebugger({ logAll: true }),
});
```

The debugger observes Drizzle statements from `client.db` and repositories, including statements inside transactions. Direct calls to `pg.sql` and `client.raw` bypass it. For a custom Drizzle setup, pass `debug.wrapPg(sql)` or `debug.wrapSqlite(raw)` as the Drizzle driver's `client` option.

## Choose what to log

| Option            | Default | Behavior                                                                                                                               |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `slowThresholdMs` | `200`   | A query is slow when its duration reaches this many milliseconds. Use a finite nonnegative number.                                     |
| `logAll`          | `false` | Include fast successes according to `sampleRate`. Slow queries and failures always produce one event each.                             |
| `format`          | `true`  | Format only statements selected for logging. Set to `false` to preserve the original text.                                             |
| `sampleRate`      | `1`     | Probability of logging each fast success when `logAll` is enabled. Accepts numbers from 0 to 1.                                        |
| `formatCacheSize` | `128`   | Maximum formatted statements retained per debugger per dialect. Set to zero to disable caching.                                        |
| `maxFormatLength` | `4096`  | Statements longer than this JavaScript string length bypass formatting and caching. The logger receives the full original text.        |
| `logger`          | Console | Send events to a custom callback. The default uses `console.warn` for slow queries and failures and `console.debug` for other queries. |

```ts
import { createQueryDebugger } from "@voidmix/drizzle/debug";

const debug = createQueryDebugger({
  format: false,
  logger({ dialect, durationMs, status, slow, code, sql }) {
    console.warn(JSON.stringify({ dialect, durationMs, status, slow, code, sql }));
  },
});
```

Each `QueryEvent` includes a dialect (`postgresql` or `sqlite`), statement text, elapsed milliseconds, a slow flag, and status (`ok` or `error`). Failures include a normalized error code. Events omit bound values, result rows, and raw errors. **Literals and comments in SQL remain visible.** Keep sensitive values in bind parameters. Drizzle's separate `logger` option can also log parameters.

## Control formatting costs

To keep every slow query and error while reviewing about 5% of fast queries, enable sampling on the debugger.

```ts
const debug = createQueryDebugger({
  logAll: true,
  sampleRate: 0.05,
  formatCacheSize: 128,
  maxFormatLength: 4096,
});
```

The debugger filters events before formatting. For selected events it reuses the formatted text of identical SQL templates, evicting the least recently used entry when the cache fills. Different bound values can reuse a template. Each dialect has its own cache. The cache stores no query results or parameter arrays.

Set both size limits to nonnegative integers. If statements contain sensitive literals, avoid logging them. Setting `formatCacheSize: 0` also prevents retaining statement text in the formatter cache. For highly variable SQL, `format: false` skips formatting and caching entirely. The standalone `formatSql` helper runs independently of debugger options.

## Interpret timings

- PostgreSQL measures the driver round trip, including time waiting for a connection. Server execution time is only part of that duration.
- SQLite measures each `all`, `get`, or `run` call. A failed `prepare` produces an error event. Successful preparation and time spent waiting to reuse a statement are excluded.
- Timing stops before formatting and logging. Both add work when enabled. For busy clients, keep `logAll` off and disable formatting if you need only timings. The debugger ignores callback exceptions and rejected promises. It does not wait for asynchronous log delivery.

Use [`createDbMonitor`](transactions.md#errors-and-timings) to time an entire operation that spans multiple statements.

## Format SQL without executing it

```ts
import { formatSql } from "@voidmix/drizzle/debug";

const display = formatSql("select * from users where id = $1", "postgresql");
```

`formatSql` accepts SQL text, a Drizzle builder with `toSQL()`, or the result of [`toSql`](sql.md#search-and-sorting). It preserves placeholders such as `$1` and `?` and falls back to the original text if formatting fails. Use the output for display only.
