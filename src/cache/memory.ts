import { detachReads, type CacheSetOptions, type CacheStore } from "./store.js";

export interface MemoryCacheOptions {
  /** Maximum number of entries retained before LRU eviction (default: 1000). */
  maxEntries?: number | undefined;
  /** Default TTL in milliseconds when not specified per `set()` (default: 60_000). */
  defaultTtlMs?: number | undefined;
  /** Optional clock provider in ms for deterministic testing (default: `Date.now`). */
  now?: (() => number) | undefined;
}

export interface MemoryCacheStats {
  hits: number;
  misses: number;
  sets: number;
  evictions: number;
  invalidations: number;
}

export interface MemoryCache extends CacheStore {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T, options?: CacheSetOptions): void;
  delete(key: string): void;
  invalidateTag(tag: string): void;
  clear(): void;
  size(): number;
  stats(): MemoryCacheStats;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number | null;
  tags: readonly string[];
}

/**
 * Zero-dependency bounded LRU + TTL in-memory cache with O(k) tag invalidation.
 * Best suited for single-instance processes or read-mostly reference data.
 */
export function createMemoryCache(options: MemoryCacheOptions = {}): MemoryCache {
  const maxEntries =
    options.maxEntries !== undefined && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.floor(options.maxEntries))
      : 1000;
  const defaultTtlMs =
    options.defaultTtlMs !== undefined && Number.isFinite(options.defaultTtlMs)
      ? Math.max(0, Math.floor(options.defaultTtlMs))
      : 60_000;
  const now = options.now ?? (() => Date.now());

  const entries = new Map<string, CacheEntry>();
  const tagIndex = new Map<string, Set<string>>();
  const counters: MemoryCacheStats = {
    hits: 0,
    misses: 0,
    sets: 0,
    evictions: 0,
    invalidations: 0,
  };

  const unlinkTags = (key: string, tags: readonly string[]) => {
    for (const tag of tags) {
      const keys = tagIndex.get(tag);
      if (!keys) continue;
      keys.delete(key);
      if (keys.size === 0) {
        tagIndex.delete(tag);
      }
    }
  };

  const removeKey = (key: string): boolean => {
    const existing = entries.get(key);
    if (!existing) return false;
    entries.delete(key);
    unlinkTags(key, existing.tags);
    return true;
  };

  const cache: MemoryCache = {
    get<T>(key: string): T | undefined {
      const entry = entries.get(key);
      if (!entry) {
        counters.misses += 1;
        return undefined;
      }
      if (entry.expiresAt !== null && now() >= entry.expiresAt) {
        removeKey(key);
        counters.misses += 1;
        return undefined;
      }
      // Refresh LRU recency by re-inserting at the tail of the Map
      entries.delete(key);
      entries.set(key, entry);
      counters.hits += 1;
      return entry.value as T;
    },

    set<T>(key: string, value: T, setOpts?: CacheSetOptions): void {
      // An explicit write supersedes any older pending cache fills.
      detachReads(cache, { key });
      if (entries.has(key)) {
        removeKey(key);
      }

      const rawTtl = setOpts?.ttlMs ?? defaultTtlMs;
      const ttlMs = Number.isFinite(rawTtl) ? Math.floor(rawTtl) : defaultTtlMs;
      const expiresAt = ttlMs > 0 ? now() + ttlMs : null;
      const tags = setOpts?.tags ? [...new Set(setOpts.tags)] : [];

      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        removeKey(oldestKey);
        counters.evictions += 1;
      }

      entries.set(key, { value, expiresAt, tags });
      for (const tag of tags) {
        let keys = tagIndex.get(tag);
        if (!keys) {
          keys = new Set<string>();
          tagIndex.set(tag, keys);
        }
        keys.add(key);
      }
      counters.sets += 1;
    },

    delete(key: string): void {
      detachReads(cache, { key });
      if (removeKey(key)) {
        counters.invalidations += 1;
      }
    },

    invalidateTag(tag: string): void {
      detachReads(cache, { tags: new Set([tag]) });
      const keys = tagIndex.get(tag);
      if (!keys) return;
      tagIndex.delete(tag);
      for (const key of keys) {
        if (removeKey(key)) {
          counters.invalidations += 1;
        }
      }
    },

    clear(): void {
      detachReads(cache);
      entries.clear();
      tagIndex.clear();
    },

    size(): number {
      return entries.size;
    },

    stats(): MemoryCacheStats {
      return { ...counters };
    },
  };
  return cache;
}
