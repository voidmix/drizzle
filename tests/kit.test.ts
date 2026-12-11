import assert from "node:assert/strict";
import test from "node:test";
import { createDrizzleConfig } from "../src/kit/index.js";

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
  });
  assert.equal(sqliteCfg.dialect, "sqlite");
  assert.equal(sqliteCfg.schema, "./src/schema.ts");
  assert.equal(sqliteCfg.out, "./drizzle");
});
