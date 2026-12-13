import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const distDir = path.resolve(import.meta.dirname, "../dist");

function collectStaticSpecifiers(code: string): string[] {
  const matches = code.matchAll(/^(?:import|export)\s+[^"']*?\bfrom\s+["']([^"']+)["']/gm);
  return [...matches].map((m) => m[1]!);
}

/**
 * Recursively collects every external (non-relative) static import specifier reachable from an entry file.
 */
function collectTransitiveExternalImports(relEntry: string): Set<string> {
  const visited = new Set<string>();
  const externals = new Set<string>();

  const visit = (absFile: string) => {
    if (visited.has(absFile)) return;
    visited.add(absFile);
    const code = fs.readFileSync(absFile, "utf8");
    for (const spec of collectStaticSpecifiers(code)) {
      if (spec.startsWith("./") || spec.startsWith("../")) {
        visit(path.resolve(path.dirname(absFile), spec));
      } else {
        externals.add(spec);
      }
    }
  };

  visit(path.join(distDir, relEntry));
  return externals;
}

test("built subpath exports isolate drivers transitively and never reference unrelated adapters", () => {
  const forbiddenAdapters = [
    "mysql",
    "mysql2",
    "better-sqlite3",
    "libsql",
    "@libsql",
    "singlestore",
    "cockroach",
    "drizzle-orm/mysql-core",
    "drizzle-orm/singlestore-core",
  ];

  const walkJs = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(full));
      else if (entry.name.endsWith(".js")) out.push(full);
    }
    return out;
  };
  for (const file of walkJs(distDir)) {
    const content = fs.readFileSync(file, "utf8");
    for (const bad of forbiddenAdapters) {
      assert.equal(
        content.includes(bad),
        false,
        `Unexpected adapter reference "${bad}" found in ${path.relative(distDir, file)}`,
      );
    }
  }

  // Formatting and driver instrumentation stay in the explicit debug subpath.
  assert.deepEqual([...collectTransitiveExternalImports("debug/index.js")], ["sql-formatter"]);
  const pkg = JSON.parse(fs.readFileSync(path.join(distDir, "../package.json"), "utf8"));
  assert.equal(pkg.peerDependenciesMeta["sql-formatter"].optional, true);
  for (const [name, entry] of Object.entries<{ import: string }>(pkg.exports)) {
    if (name === "./debug") continue;
    const external = collectTransitiveExternalImports(
      path.relative(distDir, path.resolve(distDir, "..", entry.import)),
    );
    assert.equal(external.has("sql-formatter"), false, name);
  }

  // ./cache must have ZERO external runtime dependencies (100% Edge / Browser / Node / Bun pure)
  assert.deepEqual([...collectTransitiveExternalImports("cache/index.js")], []);

  // Root, ./sql, ./pg/query, ./sqlite/query must depend ONLY on `drizzle-orm` (zero driver imports)
  for (const entry of ["index.js", "sql/index.js", "pg/query.js", "sqlite/query.js"]) {
    const ext = [...collectTransitiveExternalImports(entry)].sort();
    assert.deepEqual(
      ext,
      ["drizzle-orm"],
      `${entry} should only depend on drizzle-orm, found: ${ext.join(", ")}`,
    );
  }

  // ./pg/client only pulls drizzle-orm + postgres (zero sqlite/pglite)
  const pgClientExt = [...collectTransitiveExternalImports("pg/client.js")].sort();
  assert.equal(pgClientExt.includes("postgres"), true);
  assert.equal(
    pgClientExt.some((s) => s.includes("sqlite") || s.includes("pglite")),
    false,
  );

  // ./sqlite/client only pulls node builtins + drizzle-orm/node-sqlite (zero postgres/pglite)
  const sqliteClientExt = [...collectTransitiveExternalImports("sqlite/client.js")].sort();
  assert.equal(sqliteClientExt.includes("node:sqlite"), true);
  assert.equal(
    sqliteClientExt.some((s) => s.includes("postgres") || s.includes("pglite")),
    false,
  );

  // ./testing/pg has ZERO static externals (pglite is lazy-imported; never touches node:sqlite)
  assert.deepEqual([...collectTransitiveExternalImports("testing/pg.js")], []);

  // ./testing/sqlite never touches pglite or postgres
  const testSqliteExt = [...collectTransitiveExternalImports("testing/sqlite.js")];
  assert.equal(
    testSqliteExt.some((s) => s.includes("pglite") || s.includes("postgres")),
    false,
  );
});

test("every published entry points to non-empty JS and types inside the declared dist directory", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(distDir, "../package.json"), "utf8")) as {
    files: string[];
    exports: Record<string, { import: string; types: string }>;
  };
  assert.ok(pkg.files.includes("dist"));
  for (const [name, entry] of Object.entries(pkg.exports)) {
    for (const file of [entry.import, entry.types]) {
      assert.ok(file.startsWith("./dist/"), name);
      const resolved = path.resolve(distDir, "..", file);
      assert.ok(resolved.startsWith(distDir + path.sep), file);
      assert.ok(fs.statSync(resolved).size > 0, file);
    }
  }
});

test("declarations inline type utilities without leaking development dependencies", () => {
  for (const file of fs.readdirSync(distDir, { recursive: true })) {
    if (typeof file !== "string" || !file.endsWith(".d.ts")) continue;
    const imports = ts.preProcessFile(
      fs.readFileSync(path.join(distDir, file), "utf8"),
    ).importedFiles;
    for (const ref of imports)
      assert.doesNotMatch(ref.fileName, /^(type-fest|tagged-tag)(\/|$)/, file);
  }
});
