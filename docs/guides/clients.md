# PostgreSQL and SQLite clients

[Documentation](../README.md)

Both clients expose `db` for Drizzle queries and `repo(table, options)` for [repository operations](repositories.md). The examples assume your tables already exist. See [migrations](migrations.md) to create them.

Pass `debug` to either client to [format SQL and time individual statements](debugging.md).

## PostgreSQL

Install `postgres` with `bun add postgres` and set `DATABASE_URL`. The managed client owns a postgres.js pool. Reuse it across requests and call `await pg.close()` during shutdown.

```ts
import { createPgClient } from "@voidmix/drizzle/pg/client";
import { defineRelations } from "drizzle-orm";
import { users, projects } from "./schema.js";

const relations = defineRelations({ users, projects }, (r) => ({
  users: {
    projects: r.many.projects({ from: r.users.id, to: r.projects.userId }),
  },
}));

const pg = createPgClient({
  url: process.env.DATABASE_URL!,
  relations,
});

try {
  await pg.healthCheck();
  const repo = pg.repo(users, { idColumn: users.id });
  const user = await repo.findById(1);

  const userWithProjects = await pg.db.query.users.findFirst({
    where: { id: 1 },
    with: { projects: true },
  });
} finally {
  await pg.close();
}
```

Pass `relations` to enable typed `pg.db.query` calls. For custom queries use `pg.db.select()`. Both clients accept `logger` and `drizzleConfig`. Pool options include `maxConnections`, `idleTimeoutSeconds`, `connectTimeoutSeconds`, `prepare`, and `postgresOptions`.

### Use an existing PostgreSQL connection

The `pg/query` entry point works with compatible Drizzle handles such as node-postgres, Neon, PGlite, and Bun SQL. It does not import `postgres`. The application owns the connection lifecycle.

```ts
import { createPgRepository } from "@voidmix/drizzle/pg/query";
import { eq } from "drizzle-orm";

const usersRepo = createPgRepository(db, users, {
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
      if (!user) throw new Error("User not found");
      return user;
    },
  }));
```

Each `extend` call receives the previous methods. Use `base` inside each method so the extension follows the repository when you [bind it to a transaction](transactions.md#postgresql) or add a scope.

## SQLite

Use `":memory:"` for an ephemeral database or a file path for persistent data. The client enables foreign keys, a 5-second busy timeout, and in-memory temporary storage by default. Writable file databases also default to WAL mode.

```ts
import { createSqliteClient } from "@voidmix/drizzle/sqlite/client";
import { notes } from "./schema.js";

const sqlite = createSqliteClient({
  path: "./data/app.db",
  tempStoreMemory: true,
  cacheSizeKb: 64_000,
});

try {
  sqlite.healthCheck();
  const notesRepo = sqlite.repo(notes, {
    idColumn: notes.id,
    createdAtColumn: notes.createdAt,
    updatedAtColumn: notes.updatedAt,
    deletedAtColumn: notes.deletedAt,
  });
  const recent = notesRepo.latest(notes.createdAt);
} finally {
  sqlite.close();
}
```

Use `sqlite.raw` for direct `DatabaseSync` access, including [FTS5 queries](sql.md#sqlite-full-text-search). Transactions and repository calls are synchronous. Backups and the optional [backup before migration](migrations.md#sqlite) are asynchronous.

### Use an existing SQLite connection

Import `createSqliteRepository` from `@voidmix/drizzle/sqlite/query`. Pass a client with a compatible synchronous Drizzle `db` and `transaction(fn)` method. The query entry point imports neither `node:sqlite` nor `node:fs`.

```ts
import { createSqliteRepository } from "@voidmix/drizzle/sqlite/query";

const notesRepo = createSqliteRepository(client, notes, { idColumn: notes.id });
```
