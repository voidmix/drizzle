# Maintainer guide

[Documentation](README.md)

## Architecture

The [public entry points](reference/entry-points.md) correspond to the `exports` map in [package.json](../package.json). Keep driver imports in client modules so consumers of query helpers can use their own drivers.

| Area                                                | Responsibility                                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [Core](../src/core) and [SQL](../src/sql)           | Errors, retries, operation timing, pagination, expressions, and column helpers                     |
| [Internal modules](../src/internal)                 | Shared repository contracts, query planning, lifecycle rules, write policies, and commit callbacks |
| [PostgreSQL](../src/pg) and [SQLite](../src/sqlite) | Dialect-specific execution, repositories, transactions, clients, and migrations                    |
| [Debug](../src/debug)                               | Optional statement timing, SQL formatting, and slow query logs                                     |
| [Cache](../src/cache)                               | Request loaders, cache stores, and invalidation                                                    |
| [Kit](../src/kit) and [testing](../src/testing)     | Drizzle Kit configuration, fixtures, factories, and assertions                                     |

For a repository change, start with the [shared contract](../src/internal/contracts.ts). Each dialect assembles its repository in `repository.ts` from `repository-read.ts`, `repository-write.ts`, `repository-delete.ts`, and `repository-walk.ts`. Keep PostgreSQL asynchronous and SQLite synchronous. Check both implementations against the [shared repository tests](../integration/repository.test.mjs).

`type-fest` is a development dependency. The [build configuration](../tsdown.config.ts) inlines its types into declarations. The [export tests](../tests/exports.test.ts) check driver isolation and declaration dependencies.

The [repository implementation plan](repository-plan.md) records the original design decisions and verification results.

## Development

```bash
bun install
bun run check   # lint, format, types, build, Bun tests, Node integration tests and publint
```

The PostgreSQL integration test starts a disposable cluster on a private Unix socket. It skips locally when `initdb` or `pg_ctl` is unavailable, on Windows or when running as root.

- Use [compile-time tests](../tests/types.ts) to check inference and rejected inputs.
- Use [consumer tests](../integration/declarations.test.mjs) to verify the built declarations.
- Use [PostgreSQL regression tests](../integration/regressions.test.mjs) for concurrent writers, locks, and transaction behavior.

## Releasing

Preview the target with `bun run release current --dry-run` or `bun run release patch --dry-run`. A preview only resolves the version and checks local tag availability. It does not push or query npm.

From a clean `main` checkout, choose one command. **Each command below pushes to origin and starts publishing.**

- `bun run release current` tags the committed version in `package.json`. Use this when the version was already updated in the changeset.
- `bun run release patch`, `minor`, or `major` increments the committed version. An explicit version such as `bun run release 1.0.0-rc.1` also works.

The script checks the candidate version, commits a version change if needed, then pushes the branch and tag atomically. If the push fails, inspect the local tag and remote branch before retrying the push.

The Publish workflow checks the exact tag and its ancestry on `main`. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for `publish.yml` and the `npm` environment. Stable releases use the default npm channel. Prereleases use `next` and are marked as prereleases on GitHub. Retry a failed workflow using the original tag. If npm already has that version from the same commit, the workflow skips publishing and can finish creating the GitHub Release.
