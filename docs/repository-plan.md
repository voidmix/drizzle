# Repository implementation plan

Keep the public ESM entrypoints and driver isolation. Queries remain explicit, with plain Drizzle rows, async PostgreSQL and synchronous SQLite. No schema generation, background workers or global model registry.

| Step | Deliverable                                                                                                            | Acceptance gate                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1    | Extract shared contracts, query planning, SQL expressions, repository lifecycle, SQLite configuration and transactions | Existing behavior, type tests and import graph remain green                                                  |
| 2    | Immutable scopes, deleted views, bulk restore and delete, projections, cardinality checks, typed keys                  | Chaining and transaction rebinding preserve filters. Missing predicates fail before applying scopes          |
| 3    | Writable fields, conflict-aware creation, selective upserts, version checks and transactional patches                  | Test duplicate keys, omitted fields, forbidden fields, stale versions and rollback                           |
| 4    | Pivot attach, detach, toggle and exact or additive sync                                                                | Composite unique keys, per-owner isolation, atomic failure, explicit empty-set semantics                     |
| 5    | ID traversal, bounded pruning and test factories                                                                       | Check early exit, updates during traversal, dry run, caps, deterministic states and fixtures                 |
| 6    | Transaction callbacks, repository observers and diagnostics                                                            | Discard effects on rollback and retry. No transaction replay after commit. Keep SQLite callbacks synchronous |
| 7    | Verify published artifacts and document migration                                                                      | Run lint, formatting, type checking, build, both database suites, integration and publint. Do not publish    |

Use native Drizzle relational filters, projections, aggregates and codecs. Keep raw database access explicit. A repository scope is a query convenience, not database authorization. Reject insertion through arbitrary SQL scopes because the correct creation attributes cannot be inferred. Require a unique constraint for conflict targets and pivot pairs.

## Subsequent independent work

Evaluate additional database-specific work separately with real driver benchmarks and compatibility tests. Candidates include COPY, notifications, search, replica routing, backup restoration and OpenTelemetry integrations. Changes to default delete behavior, cursor formats or return shapes require a separate compatibility decision.
