import assert from "node:assert/strict";
import test from "node:test";
import { pgTable, text } from "drizzle-orm/pg-core";
import {
  cachedQuery,
  createBatchLoader,
  createByIdLoader,
  createMemoryCache,
  createNamespacedCache,
  invalidateTags,
} from "../src/cache/index.js";
import { createPgRepository } from "../src/pg/query.js";
import { createTestPg } from "../src/testing/pg.js";

const users = pgTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
});

test("createMemoryCache supports bounded LRU eviction, TTL expiry, tag invalidation, and stats", () => {
  let nowMs = 1_000;
  const cache = createMemoryCache({
    maxEntries: 2,
    defaultTtlMs: 5_000,
    now: () => nowMs,
  });

  cache.set("k1", "v1", { tags: ["group:a"] });
  cache.set("k2", "v2", { tags: ["group:a", "group:b"] });
  // Touch k1 so k2 becomes least-recently-used
  assert.equal(cache.get("k1"), "v1");

  // Adding k3 evicts k2 (LRU)
  cache.set("k3", "v3", { ttlMs: 1_000, tags: ["group:b"] });
  assert.equal(cache.get("k2"), undefined);
  assert.equal(cache.get("k1"), "v1");
  assert.equal(cache.get("k3"), "v3");
  assert.equal(cache.size(), 2);

  // Advance clock past k3 TTL (1000ms), k1 (5000ms) remains valid
  nowMs += 1_500;
  assert.equal(cache.get("k3"), undefined);
  assert.equal(cache.get("k1"), "v1");

  // Tag invalidation removes k1
  cache.invalidateTag("group:a");
  assert.equal(cache.get("k1"), undefined);
  assert.equal(cache.size(), 0);

  const stats = cache.stats();
  assert.equal(stats.evictions, 1);
  assert.ok(stats.hits >= 3);
  assert.ok(stats.invalidations >= 1);
});

test("cachedQuery supports singleflight stampede protection, bypass, cacheNull, namespaces, and invalidateTags", async () => {
  const baseCache = createMemoryCache({ defaultTtlMs: 60_000 });
  const tenantA = createNamespacedCache(baseCache, "tenantA");
  const tenantB = createNamespacedCache(baseCache, "tenantB");

  // Singleflight coalesces concurrent cache misses into a single fetcher call
  let fetchCount = 0;
  const loadConfig = () =>
    cachedQuery(tenantA, { key: "config", tags: ["config"] }, async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { featureFlag: true };
    });

  const [r1, r2, r3] = await Promise.all([loadConfig(), loadConfig(), loadConfig()]);
  assert.equal(fetchCount, 1);
  assert.deepEqual(r1, { featureFlag: true });
  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);

  // Namespace isolation: tenantB does not see tenantA's entry
  await tenantB.set("config", { featureFlag: false }, { tags: ["config"] });
  assert.deepEqual(await tenantA.get("config"), { featureFlag: true });
  assert.deepEqual(await tenantB.get("config"), { featureFlag: false });

  // Bypass skips cache reads and writes (e.g. inside DB transactions)
  const bypassed = await cachedQuery(tenantA, { key: "config", bypass: true }, async () => {
    fetchCount += 1;
    return { featureFlag: false };
  });
  assert.deepEqual(bypassed, { featureFlag: false });
  assert.equal(fetchCount, 2);
  // Original cached entry untouched by bypassed call
  assert.deepEqual(await tenantA.get("config"), { featureFlag: true });

  // Null results are not cached by default unless cacheNull: true
  let nullCalls = 0;
  await cachedQuery(tenantA, { key: "missing" }, async () => {
    nullCalls += 1;
    return null;
  });
  await cachedQuery(tenantA, { key: "missing" }, async () => {
    nullCalls += 1;
    return null;
  });
  assert.equal(nullCalls, 2);

  await cachedQuery(tenantA, { key: "missing_cached", cacheNull: true }, async () => {
    nullCalls += 1;
    return null;
  });
  await cachedQuery(tenantA, { key: "missing_cached", cacheNull: true }, async () => {
    nullCalls += 1;
    return null;
  });
  assert.equal(nullCalls, 3);

  // Tag invalidation only clears tenantA's tag, leaving tenantB intact
  await invalidateTags(tenantA, ["config"]);
  assert.equal(await tenantA.get("config"), undefined);
  assert.deepEqual(await tenantB.get("config"), { featureFlag: false });
});

test("createBatchLoader and createByIdLoader coalesce N+1 queries against real PostgreSQL (PGlite)", async () => {
  const pg = await createTestPg({
    ddl: "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);",
  });
  try {
    const repo = createPgRepository(pg.db, users, { idColumn: users.id });
    await repo.batchInsert([
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
      { id: "u3", name: "Carol" },
    ]);

    let dbBatchCalls = 0;
    const userLoader = createByIdLoader(async (ids: readonly string[]) => {
      dbBatchCalls += 1;
      return repo.findByIds(ids);
    }, "id");

    // 4 concurrent loads (including duplicate u1 and missing u999) execute ONE SQL query
    const [u1a, u2, u1b, missing] = await Promise.all([
      userLoader.load("u1"),
      userLoader.load("u2"),
      userLoader.load("u1"),
      userLoader.load("u999"),
    ]);
    assert.equal(dbBatchCalls, 1);
    assert.equal(u1a?.name, "Alice");
    assert.equal(u1b?.name, "Alice");
    assert.equal(u2?.name, "Bob");
    assert.equal(missing, null);

    // Prime avoids another DB call for u3
    userLoader.prime("u3", { id: "u3", name: "Carol Primed" });
    assert.equal((await userLoader.load("u3"))?.name, "Carol Primed");
    assert.equal(dbBatchCalls, 1);

    // Clear evicts u3 so next load fetches fresh from DB
    userLoader.clear("u3");
    assert.equal((await userLoader.load("u3"))?.name, "Carol");
    assert.equal(dbBatchCalls, 2);

    // Error handling evicts failed keys so subsequent retry can succeed
    let shouldFail = true;
    const flakyLoader = createBatchLoader<string, string>({
      async batchLoadFn(keys) {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("transient batch error");
        }
        return keys.map((k) => `ok:${k}`);
      },
    });
    await assert.rejects(() => flakyLoader.load("x"), /transient batch error/);
    assert.equal(await flakyLoader.load("x"), "ok:x");
  } finally {
    await pg.close();
  }
});

test("namespace boundaries separate colon keys, child paths, literal delimiters and tags", async () => {
  const root = createMemoryCache();
  const org = createNamespacedCache(root, "org");
  const child = createNamespacedCache(org, "finance");
  const separate = createNamespacedCache(root, "org:finance");
  const slash = createNamespacedCache(root, "org/finance");
  const escaped = createNamespacedCache(root, "org%3Afinance");
  await org.set("finance:report", 1, { tags: ["finance:reports"] });
  await cachedQuery(child, { key: "report", tags: ["reports"] }, () => 2);
  await separate.set("report", 3, { tags: ["reports"] });
  await slash.set("report", 4);
  await escaped.set("report", 5);
  const values = () =>
    Promise.all([
      org.get("finance:report"),
      child.get("report"),
      separate.get("report"),
      slash.get("report"),
      escaped.get("report"),
    ]);
  assert.deepEqual(await values(), [1, 2, 3, 4, 5]);
  await invalidateTags(separate, ["reports"]);
  assert.deepEqual(await values(), [1, 2, undefined, 4, 5]);
  await org.clear?.();
  assert.deepEqual(await values(), [undefined, undefined, undefined, 4, 5]);
});

test("manual writes supersede pending cache fills, including namespace aliases", async () => {
  const root = createMemoryCache();
  for (const store of [root, createNamespacedCache(root, "org")]) {
    let finish!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const old = cachedQuery(store, { key: "item" }, () => gate);
    await Promise.resolve();
    const writer = store === root ? root : createNamespacedCache(root, "org");
    await writer.set("item", "updated");
    const next = cachedQuery(store, { key: "item" }, () => "unexpected miss");
    finish("old");
    assert.equal(await old, "old");
    assert.equal(await next, "updated");
    assert.equal(await store.get("item"), "updated");
  }
});
