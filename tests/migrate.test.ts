import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sql } from "drizzle-orm";
import type { Sql } from "postgres";
import { runPgMigrations } from "../src/pg/client.js";
import { createSqliteClient, runSqliteMigrations } from "../src/sqlite/client.js";
import { createTestPg } from "../src/testing/pg.js";

function writeMigration(rootDir: string, folderName: string, sqlText: string): void {
  const dir = path.join(rootDir, folderName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "migration.sql"), sqlText, "utf8");
}

test("SQLite migrations: auto-migrate on open, idempotent migrate, backupBeforeMigrate, and readOnly guard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voidmix-drizzle-sqlite-mig-"));
  const migrationsFolder = path.join(tmpDir, "migrations");
  const dbPath = path.join(tmpDir, "app.db");

  try {
    writeMigration(
      migrationsFolder,
      "20260101000000_init",
      [
        "CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL);",
        "--> statement-breakpoint",
        "CREATE INDEX idx_items_name ON items (name);",
      ].join("\n"),
    );

    // 1. Auto-migrate on startup
    const client = createSqliteClient({ path: dbPath, migrationsFolder });
    try {
      client.raw.prepare("INSERT INTO items (id, name) VALUES (?, ?)").run("i_1", "alpha");
      const rows = (
        client.raw.prepare("SELECT id, name FROM items").all() as Array<{
          id: string;
          name: string;
        }>
      ).map(({ id, name }) => ({ id, name }));
      assert.deepEqual(rows, [{ id: "i_1", name: "alpha" }]);

      // 2. Idempotent re-run with integrity verification
      const rerun = client.migrate({ migrationsFolder, verifyIntegrity: true });
      assert.equal(rerun.ok, true);
      assert.equal(rerun.migrationsFolder, migrationsFolder);
      assert.equal(rerun.integrityOk, true);
      assert.equal(typeof rerun.durationMs, "number");

      // 3. Incremental migration with automatic pre-migration hot backup
      writeMigration(
        migrationsFolder,
        "20260102000000_add_tag",
        "ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT 'general';",
      );

      const upgraded = await runSqliteMigrations(client, {
        migrationsFolder,
        backupBeforeMigrate: true,
        verifyIntegrity: true,
      });
      assert.equal(upgraded.ok, true);
      assert.equal(upgraded.integrityOk, true);
      assert.ok(upgraded.backupPath);
      assert.equal(fs.existsSync(upgraded.backupPath), true);

      // Live DB has the new column
      const liveRow = client.raw
        .prepare("SELECT id, name, tag FROM items WHERE id = ?")
        .get("i_1") as { id: string; name: string; tag: string };
      assert.deepEqual({ ...liveRow }, { id: "i_1", name: "alpha", tag: "general" });

      // Pre-migration backup is readable in readOnly mode and preserves pre-migration schema/data
      const backupClient = createSqliteClient({ path: upgraded.backupPath, readOnly: true });
      try {
        const backupRows = (
          backupClient.raw.prepare("SELECT id, name FROM items").all() as Array<{
            id: string;
            name: string;
          }>
        ).map(({ id, name }) => ({ id, name }));
        assert.deepEqual(backupRows, [{ id: "i_1", name: "alpha" }]);
        assert.throws(() => backupClient.raw.prepare("SELECT tag FROM items").all());
      } finally {
        backupClient.close();
      }
    } finally {
      client.close();
    }

    // 4. Reject migrationsFolder on readOnly clients
    assert.throws(
      () => createSqliteClient({ path: dbPath, readOnly: true, migrationsFolder }),
      /readOnly/i,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PostgreSQL migrations: createTestPg, runPgMigrations, custom schema/table, and advisory lock lifecycle", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voidmix-drizzle-pg-mig-"));
  const migrationsFolder = path.join(tmpDir, "migrations");

  try {
    writeMigration(
      migrationsFolder,
      "20260101000000_init",
      [
        "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE);",
        "--> statement-breakpoint",
        "CREATE INDEX idx_accounts_email ON accounts (email);",
      ].join("\n"),
    );

    // 1. Apply migrations via createTestPg({ migrationsFolder })
    const pg = await createTestPg({ migrationsFolder });
    try {
      await pg.db.execute(
        sql`INSERT INTO accounts (id, email) VALUES ('a_1', 'alice@example.com')`,
      );
      const res = await pg.pglite.query<{ id: string; email: string }>(
        "SELECT id, email FROM accounts",
      );
      assert.deepEqual(res.rows, [{ id: "a_1", email: "alice@example.com" }]);

      // 2. Apply incremental migration via runPgMigrations with advisory lock lifecycle verification
      writeMigration(
        migrationsFolder,
        "20260102000000_add_tier",
        "ALTER TABLE accounts ADD COLUMN tier TEXT NOT NULL DEFAULT 'free';",
      );

      const events: string[] = [];
      const fakeReserved = Object.assign(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          const query = strings.join("?").trim();
          events.push(`sql:${query}|args:${values.join(",")}`);
          return Promise.resolve([]);
        },
        {
          release() {
            events.push("release");
          },
        },
      );
      const fakePool = {
        reserve() {
          events.push("reserve");
          return Promise.resolve(fakeReserved);
        },
      } as unknown as Sql;

      const migResult = await runPgMigrations(
        pg.db,
        {
          migrationsFolder,
          advisoryLock: "app:deploy:migrate",
          verifyConnection: true,
        },
        fakePool,
      );

      assert.equal(migResult.ok, true);
      assert.equal(migResult.migrationsFolder, migrationsFolder);
      assert.equal(migResult.lockKey, "app:deploy:migrate");
      assert.equal(typeof migResult.durationMs, "number");

      assert.equal(events[0], "reserve");
      assert.match(events[1] ?? "", /pg_advisory_lock.*args:app:deploy:migrate/);
      assert.match(events[2] ?? "", /pg_advisory_unlock.*args:app:deploy:migrate/);
      assert.equal(events[3], "release");

      const updated = await pg.pglite.query<{ id: string; tier: string }>(
        "SELECT id, tier FROM accounts WHERE id = 'a_1'",
      );
      assert.deepEqual(updated.rows, [{ id: "a_1", tier: "free" }]);

      // 3. Failing migration still unlocks and releases the reserved connection
      writeMigration(migrationsFolder, "20260103000000_broken", "THIS IS NOT VALID SQL SYNTAX;");

      events.length = 0;
      await assert.rejects(() =>
        runPgMigrations(pg.db, { migrationsFolder, advisoryLock: "app:fail:lock" }, fakePool),
      );
      assert.equal(events[0], "reserve");
      assert.match(events[1] ?? "", /pg_advisory_lock.*args:app:fail:lock/);
      assert.match(events[2] ?? "", /pg_advisory_unlock.*args:app:fail:lock/);
      assert.equal(events[3], "release");
    } finally {
      await pg.close();
    }

    // 4. Custom migrationsSchema & migrationsTable without advisory lock pool
    const customDir = path.join(tmpDir, "custom-migrations");
    writeMigration(customDir, "20260101000000_ping", "CREATE TABLE pings (id INT PRIMARY KEY);");
    const pg2 = await createTestPg();
    try {
      const res = await runPgMigrations(pg2.db, {
        migrationsFolder: customDir,
        migrationsSchema: "meta_ops",
        migrationsTable: "schema_history",
        advisoryLock: false,
      });
      assert.equal(res.ok, true);
      assert.equal(res.lockKey, undefined);

      const history = await pg2.pglite.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM meta_ops.schema_history",
      );
      assert.equal(history.rows[0]?.count, "1");
    } finally {
      await pg2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
