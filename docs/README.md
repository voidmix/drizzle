# @voidmix/drizzle documentation

Start with the [in-memory SQLite example](../README.md#quick-start) or [connect to PostgreSQL](guides/clients.md#postgresql). These guides describe the code in this checkout. For a released version, open the matching Git tag.

## Guides

| Task                                                    | Guide                                                                                                                               |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Open a connection or reuse a Drizzle handle             | [PostgreSQL and SQLite clients](guides/clients.md)                                                                                  |
| Filter reads, control writes, or recover deleted rows   | [Repositories](guides/repositories.md)                                                                                              |
| Manage join tables or process large datasets            | [Relationship writes](guides/repositories.md#relationship-writes) and [pagination](guides/repositories.md#pagination-and-traversal) |
| Handle retries, locks, and side effects                 | [Transactions and observers](guides/transactions.md)                                                                                |
| Format SQL and trace slow queries                       | [Query debugging](guides/debugging.md)                                                                                              |
| Build search filters, sort results, or aggregate JSON   | [SQL expressions](guides/sql.md)                                                                                                    |
| Batch requests and invalidate cached results            | [Batching and caching](guides/caching.md)                                                                                           |
| Generate migrations, back up SQLite, or run maintenance | [Migrations and maintenance](guides/migrations.md)                                                                                  |
| Test repositories with PGlite or SQLite                 | [Testing and factories](guides/testing.md)                                                                                          |

## Reference

- [Entry points and peer dependencies](reference/entry-points.md) lists the imports for each driver and runtime.
- [Upgrade notes](reference/upgrading.md) cover changes to transactions, writes, cursors, and cache keys.

## For maintainers

- [Architecture, development, and releases](maintaining.md) explains where to make changes and how to verify them.
- [Repository implementation plan](repository-plan.md) records completed phases, verification results, and ideas for future work.
