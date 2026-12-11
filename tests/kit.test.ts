import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryCache } from "../src/cache/index.js";
import { createDrizzleConfig } from "../src/kit/index.js";
import type { CreatePgClientOptions, PgMigrateOptions } from "../src/pg/client.js";
import { createSqliteClient } from "../src/sqlite/client.js";

test("@voidmix/drizzle/kit creates PostgreSQL and SQLite Drizzle Kit configs", () => {
  const pgCfg = createDrizzleConfig({
    dialect: "postgresql",
    schema: "./src/schema.ts",
    out: "./drizzle",
    url: "postgres://postgres:postgres@127.0.0.1:5432/kipivo",
  });
  assert.equal(pgCfg.dialect, "postgresql");
  assert.equal(pgCfg.schema, "./src/schema.ts");
  assert.equal(pgCfg.out, "./drizzle");

  const sqliteCfg = createDrizzleConfig({
    dialect: "sqlite",
    url: "./local.db",
    schema: undefined,
    out: undefined,
    breakpoints: undefined,
    verbose: undefined,
  });
  assert.equal(sqliteCfg.dialect, "sqlite");
  assert.equal(sqliteCfg.schema, "./src/schema.ts");
  assert.equal(sqliteCfg.out, "./drizzle");

  // Compile-time + runtime verification under exactOptionalPropertyTypes: true
  const pgOpts: CreatePgClientOptions = {
    url: "postgres://localhost/test",
    maxConnections: undefined,
    idleTimeoutSeconds: undefined,
    connectTimeoutSeconds: undefined,
    prepare: undefined,
  };
  const migOpts: PgMigrateOptions = {
    migrationsFolder: "./drizzle",
    migrationsTable: undefined,
    migrationsSchema: undefined,
    advisoryLock: undefined,
    verifyConnection: undefined,
  };
  assert.equal(pgOpts.url, "postgres://localhost/test");
  assert.equal(migOpts.migrationsFolder, "./drizzle");

  const mem = createMemoryCache({ maxEntries: undefined, defaultTtlMs: undefined, now: undefined });
  mem.set("k", 1, { ttlMs: undefined, tags: undefined });
  assert.equal(mem.get("k"), 1);

  const sqlite = createSqliteClient({
    path: ":memory:",
    wal: undefined,
    foreignKeys: undefined,
    busyTimeoutMs: undefined,
    synchronous: undefined,
    tempStoreMemory: undefined,
    cacheSizeKb: undefined,
    migrationsFolder: undefined,
  });
  try {
    assert.equal(sqlite.healthCheck().ok, true);
  } finally {
    sqlite.close();
  }
});
