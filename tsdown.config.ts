import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "sql/index": "src/sql/index.ts",
    "debug/index": "src/debug/index.ts",
    "cache/index": "src/cache/index.ts",
    "pg/index": "src/pg/index.ts",
    "pg/query": "src/pg/query.ts",
    "pg/client": "src/pg/client.ts",
    "sqlite/index": "src/sqlite/index.ts",
    "sqlite/query": "src/sqlite/query.ts",
    "sqlite/client": "src/sqlite/client.ts",
    "kit/index": "src/kit/index.ts",
    "testing/index": "src/testing/index.ts",
    "testing/pg": "src/testing/pg.ts",
    "testing/sqlite": "src/testing/sqlite.ts",
  },
  format: ["esm"],
  fixedExtension: false,
  dts: true,
  clean: true,
  sourcemap: true,
  deps: {
    onlyBundle: ["type-fest"],
    neverBundle: [
      "drizzle-orm",
      /^drizzle-orm\//,
      "drizzle-kit",
      /^drizzle-kit\//,
      "postgres",
      "sql-formatter",
      "@electric-sql/pglite",
    ],
  },
});
