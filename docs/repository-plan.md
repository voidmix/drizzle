# Repository implementation plan

[Documentation](README.md)

This record covers the completed implementation and the checks run at that time. For current usage, see the [repository guide](guides/repositories.md).

The existing ESM entry points remain unchanged. PostgreSQL operations are asynchronous, and SQLite operations are synchronous. Applications use Drizzle directly for relational queries, column mapping, and raw SQL. The repository layer handles common application operations.

## Implementation phases

| Phase | Deliverables                                                                                                                        | Acceptance criteria                                                                                                                         | Status   |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1     | Separate modules for internal types, query planning, SQL expressions, SQLite transactions, and PRAGMA configuration                 | Existing entry points and types remain compatible, drivers stay isolated, and existing tests pass.                                          | Complete |
| 2     | Query scopes, views of soft-deleted rows, projections, single-row checks, bulk soft deletes and restores                            | Extensions and transaction rebinding preserve filters. Bulk writes without a required predicate fail.                                       | Complete |
| 3     | Writable field allowlists, find-or-create by unique key, selective upserts, batch updates, and optimistic locking                   | Two PostgreSQL clients creating the same record insert only one row. Stale writes fail, and failed batch updates roll back.                 | Complete |
| 4     | Attach, detach, toggle, and sync many-to-many links, including updates to link attributes                                           | Changes stay within one owner’s links. Tests cover duplicate keys, empty sets, and transaction rollback.                                    | Complete |
| 5     | ID-based batch reads, bidirectional pagination, pruning previews, and test data factories                                           | Tests cover updates during iteration, early exit, batch limits, tied sort values, and column defaults.                                      | Complete |
| 6     | Single-row events, post-commit callbacks, retry notifications, transaction isolation levels, and timeouts                           | Failed attempts discard callbacks. An inner rollback leaves the outer transaction intact. Post-commit failures never trigger a write retry. | Complete |
| 7     | Separate modules for repository assembly, reads, writes, deletes, and iteration, plus aggregation, replication, and atomic counters | Both databases pass the same behavioral tests. Tests verify the `returning` overloads and generated type declarations.                      | Complete |
| 8     | Operation timing, PostgreSQL row locks and JSONB writes, and SQLite maintenance                                                     | A second PostgreSQL connection skips locked rows. JSONB preserves nested structures. SQLite validates checkpoint parameters.                | Complete |
| 9     | Compatibility notes, usage documentation, and pre-release checks                                                                    | `bun run check` and `git diff --check` pass. Commits remain local.                                                                          | Complete |

## Design boundaries

- `src/internal` contains shared logic for lifecycle management, input validation, write policies, batching, and cursor calculation. Each dialect handles SQL execution and its synchronous or asynchronous behavior.
- Scopes filter repository queries. Native Drizzle operations remain independent. Supply explicit field values when inserting rows. Repositories with arbitrary SQL scopes reject record creation.
- `deleteById` still permanently deletes rows. Use `restoreById` or `restoreWhere` to recover soft-deleted rows. Preview pruning before running it, and set a row limit or wrap the operation in an outer transaction as needed.
- The original `batchUpdate` implementation wrote rows sequentially. See the [current batching behavior](guides/repositories.md#updating-different-rows). Each row can specify different fields and an expected version. Use chunked upserts for large imports. Query timing requires explicit instrumentation. The library installs no global interceptors.
- TypeScript and runtime checks both enforce writable field allowlists. `type-fest` remains a development dependency. The build inlines the required types into declaration files and adds no runtime dependencies.

## Upgrade and regression checklist

1. Review the [compile-time tests](../tests/types.ts) for column ownership, ID types, cursor keys, and field allowlists. Replace references to same-named columns from other tables with columns from the target table.
2. Verify unique keys, composite unique constraints on join tables, and non-null version columns with appropriate defaults. The library leaves application schemas unchanged. Upserts retain their existing defaults. For partial updates, explicitly set `updateMode: "provided"`.
3. Run the [shared contract tests](../integration/repository.test.mjs) against PGlite and in-memory SQLite. Use the [PostgreSQL regression tests](../integration/regressions.test.mjs) to verify transactions, concurrency, and driver behavior against a real server.
4. Run the [build artifact tests](../tests/exports.test.ts) to check driver isolation and declaration dependencies. Follow the project’s CI matrix for Node 22 and 24 before release. This implementation leaves the package version unchanged and does not publish to npm.

## Follow-up evaluations

| Area                                                          | Prerequisites and acceptance criteria                                                                                                                                                                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High-throughput per-row updates and `COPY`                    | Benchmark real connections across column counts, batch sizes, and round-trip latencies. Before replacing the current implementation, verify partial failure handling, result ordering, and compatibility with existing transaction semantics. |
| PostgreSQL notifications, full-text search, and read replicas | Define how to recover from disconnects, migrate indexes, and maintain read-after-write consistency. Keep drivers optional.                                                                                                                    |
| SQLite backup restoration and long-term maintenance           | Test restore integrity, destination overwrite policies, and file locking on temporary copies. Never overwrite an existing database by default.                                                                                                |
| Automatic tracing and OpenTelemetry                           | Verify driver compatibility, log redaction, and instrumentation overhead. Integrate through optional adapters.                                                                                                                                |
| Stable API release                                            | Prepare a compatibility matrix, performance baselines, and an upgrade guide. Schedule the release separately.                                                                                                                                 |

## Verification results at completion

- With Node 22.23.3 and Bun 1.4.5, `bun run check` passed all 44 Bun tests and 38 Node integration tests. Static checks, the build, and publint also passed.
- All 38 integration tests passed again on Node 24.24.0 with no skips. Coverage included a temporary PostgreSQL instance, PGlite, SQLite, and [consumer-side type checking](../integration/declarations.test.mjs).
- Build artifact checks covered public subpaths, development dependency isolation, and negative tests for protected fields. This verification did not include throughput benchmarks.
