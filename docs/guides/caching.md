# Batching and caching

[Documentation](../README.md)

Use a loader to combine reads within one request. Use a separate cache store when results can be reused across requests.

## Batch reads within a request

Create a loader for each request and bind it to the caller's repository view. These concurrent reads share a single `findByIds` call.

```ts
import { createByIdLoader } from "@voidmix/drizzle/cache";

const userLoader = createByIdLoader(usersRepo.findByIds, "id");
const [first, second] = await Promise.all([userLoader.load(1), userLoader.load(2)]);
```

The loader compares keys by identity. Supply `cacheKeyFn` for compound keys and `maxConcurrentBatches` to limit parallel calls. If the request modifies a record, clear its local result with `userLoader.clear(id)`. Use `createBatchLoader` for custom lookups.

## Cache results across requests

`createMemoryCache` uses LRU eviction and time-based expiry. Create the store once and include all inputs that affect the result in the cache key, including the tenant and access scope.

```ts
import { cachedQuery, createMemoryCache, invalidateTags } from "@voidmix/drizzle/cache";

const cache = createMemoryCache({ maxEntries: 1000, defaultTtlMs: 30_000 });

function loadSettings(orgId: string) {
  const tag = "org:" + orgId;
  return cachedQuery(cache, { key: tag + ":settings", tags: [tag], ttlMs: 60_000 }, () =>
    settingsRepo.findById(orgId),
  );
}
```

Concurrent misses for the same key share a pending query by default. Set `dedupeInFlight: false` to disable sharing. Set `cacheNull: true` to cache missing results.

## Invalidate after commit

Inside a transaction, use the transaction-bound repository and pass `bypass: true` to `cachedQuery` to skip both cache reads and writes. Invalidate matching tags after a successful commit.

```ts
await pg.transaction(async (tx, ctx) => {
  await settingsRepo.withTx(tx).updateByIdOrThrow("acme", { theme: "dark" });
  ctx.afterCommit(() => invalidateTags(cache, ["org:acme"]));
});
```

For SQLite, await invalidation after the synchronous transaction returns. See [transactions](transactions.md) for callback and retry behavior.

A custom `CacheStore` needs `invalidateTag` for tag invalidation. Use `createNamespacedCache(store, namespace)` to isolate keys and tags. Clearing a namespace requires tag support and clears its descendants. Invalidation detaches pending reads in this process. Coordinate other processes through the shared backend.
