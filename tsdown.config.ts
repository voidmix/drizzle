import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    pg: "src/pg.ts",
    sqlite: "src/sqlite.ts",
    kit: "src/kit.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  fixedExtension: false,
  dts: true,
  clean: true,
  sourcemap: true,
  deps: {
    neverBundle: [
      "drizzle-orm",
      /^drizzle-orm\//,
      "drizzle-kit",
      /^drizzle-kit\//,
      "postgres",
      "@electric-sql/pglite",
    ],
  },
});
