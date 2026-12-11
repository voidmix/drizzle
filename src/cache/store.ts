import type { Promisable } from "type-fest";

export interface CacheSetOptions {
  /** Time-to-live in milliseconds. */
  ttlMs?: number | undefined;
  /** Optional invalidation tags (e.g. `["users", "user:u_1"]`). */
  tags?: readonly string[] | undefined;
}

/**
 * Minimal pluggable cache backend contract compatible with `createMemoryCache`,
 * Redis, Upstash, or Cloudflare KV adapters.
 */
export interface CacheStore {
  get<T>(key: string): Promisable<T | undefined>;
  set<T>(key: string, value: T, options?: CacheSetOptions): Promisable<void>;
  delete(key: string): Promisable<void>;
  /** Optional tag-based bulk invalidation. */
  invalidateTag?(tag: string): Promisable<void>;
  clear?(): Promisable<void>;
}

export interface CachedQueryOptions {
  /** Cache entry key. */
  key: string;
  /** Optional TTL in milliseconds. */
  ttlMs?: number | undefined;
  /** Optional tags associated with this entry for bulk invalidation. */
  tags?: readonly string[] | undefined;
  /**
   * When `true`, skips both cache reads and writes (always pass `true` inside active DB transactions
   * so uncommitted or rolled-back writes never pollute the cache).
   */
  bypass?: boolean | undefined;
  /** Whether to store `null` results in cache (default: false). */
  cacheNull?: boolean | undefined;
  /**
   * Coalesce concurrent cache misses for the same key into a single underlying DB fetch
   * (cache-stampede / singleflight protection, default: true).
   */
  dedupeInFlight?: boolean | undefined;
}

const inFlightByStore = new WeakMap<CacheStore, Map<string, Promise<unknown>>>();

function getStoreInFlightMap(store: CacheStore): Map<string, Promise<unknown>> {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    inFlightByStore.set(store, map);
  }
  return map;
}

/**
 * Explicit read-through query cache with optional singleflight stampede protection,
 * tag invalidation, and transaction bypass.
 */
export async function cachedQuery<T>(
  store: CacheStore,
  options: CachedQueryOptions,
  fetcher: () => Promisable<T>,
): Promise<T> {
  if (options.bypass) {
    return await fetcher();
  }

  const cached = await store.get<T>(options.key);
  if (cached !== undefined) {
    return cached;
  }

  const dedupe = options.dedupeInFlight ?? true;
  const inFlightMap = dedupe ? getStoreInFlightMap(store) : undefined;
  const existing = inFlightMap?.get(options.key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }

  const loadPromise = (async () => {
    const value = await fetcher();
    const shouldCache = value !== undefined && (value !== null || options.cacheNull === true);
    if (shouldCache) {
      await store.set(options.key, value, {
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.tags !== undefined ? { tags: options.tags } : {}),
      });
    }
    return value;
  })();

  if (inFlightMap) {
    inFlightMap.set(options.key, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (inFlightMap.get(options.key) === loadPromise) {
        inFlightMap.delete(options.key);
      }
    }
  }

  return loadPromise;
}

/**
 * Invalidates one or more tags on a tag-capable `CacheStore`.
 */
export async function invalidateTags(store: CacheStore, tags: readonly string[]): Promise<void> {
  const invalidateTag = store.invalidateTag;
  if (!invalidateTag || tags.length === 0) return;
  if (tags.length === 1) {
    await invalidateTag.call(store, tags[0]!);
    return;
  }
  const uniqueTags = [...new Set(tags)];
  await Promise.all(uniqueTags.map((tag) => invalidateTag.call(store, tag)));
}

/**
 * Wraps a `CacheStore` so every key and tag is automatically prefixed with `${namespace}:`.
 * Useful for multi-tenant isolation or scoping caches per repository/module.
 */
export function createNamespacedCache(store: CacheStore, namespace: string): CacheStore {
  const prefix = namespace.endsWith(":") ? namespace : `${namespace}:`;
  const scopeKey = (key: string) => `${prefix}${key}`;
  const scopeTag = (tag: string) => `${prefix}${tag}`;

  return {
    get<T>(key: string) {
      return store.get<T>(scopeKey(key));
    },
    set<T>(key: string, value: T, options?: CacheSetOptions) {
      return store.set(scopeKey(key), value, {
        ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options?.tags !== undefined ? { tags: options.tags.map(scopeTag) } : {}),
      });
    },
    delete(key: string) {
      return store.delete(scopeKey(key));
    },
    ...(store.invalidateTag
      ? {
          invalidateTag(tag: string) {
            return store.invalidateTag!(scopeTag(tag));
          },
        }
      : {}),
    ...(store.clear
      ? {
          clear() {
            return store.clear!();
          },
        }
      : {}),
  };
}
