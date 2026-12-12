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

interface PendingRead {
  tags: readonly string[];
  shared?: Promise<unknown>;
  write?: PromiseLike<void>;
}

const pending = new WeakMap<CacheStore, Map<string, Set<PendingRead>>>();
interface Namespace {
  store: CacheStore;
  prefix: string;
  tags: readonly string[];
}

const namespaces = new WeakMap<CacheStore, Namespace>();

function scopedTags(scope: Namespace, tags: readonly string[] = []) {
  return [...scope.tags, ...tags.map((tag) => scope.prefix + tag)];
}

// Detach readers synchronously so a subsequent miss cannot join an obsolete fetch.
// A backend write that has already started must finish before its entries are evicted.
export function detachReads(
  store: CacheStore,
  filter?: { key?: string; tags?: ReadonlySet<string> },
) {
  const reads = pending.get(store);
  const writes: PromiseLike<void>[] = [];
  if (!reads?.size) return writes;
  const tags = filter?.tags;
  const keys = filter?.key === undefined ? reads.keys() : [filter.key];
  for (const key of keys) {
    const group = reads.get(key);
    if (!group) continue;
    for (const read of group) {
      if (tags && !read.tags.some((tag) => tags.has(tag))) continue;
      if (read.write) writes.push(read.write);
      group.delete(read);
    }
    if (!group.size) reads.delete(key);
  }
  return writes;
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

  const scope = namespaces.get(store);
  if (scope) {
    return cachedQuery(
      scope.store,
      {
        ...options,
        key: scope.prefix + options.key,
        tags: scopedTags(scope, options.tags),
      },
      fetcher,
    );
  }

  const { key, tags = [], dedupeInFlight = true } = options;
  let reads = pending.get(store);
  if (!reads) {
    reads = new Map();
    pending.set(store, reads);
  }
  let group = reads.get(key);
  if (!group) {
    group = new Set();
    reads.set(key, group);
  }
  if (dedupeInFlight) {
    for (const read of group) {
      if (read.shared) return read.shared as Promise<T>;
    }
  }

  const read: PendingRead = { tags };
  group.add(read);
  const load = async () => {
    const cached = await store.get<T>(key);
    if (cached !== undefined) return cached;
    const value = await fetcher();
    if (group.has(read) && value !== undefined && (value !== null || options.cacheNull)) {
      const write = store.set(key, value, {
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.tags !== undefined ? { tags } : {}),
      });
      if (write) {
        read.write = write;
        await write;
      }
    }
    return value;
  };
  const result = load();
  if (dedupeInFlight) read.shared = result;
  try {
    return await result;
  } finally {
    group.delete(read);
    if (!group.size && reads.get(key) === group) reads.delete(key);
  }
}

/**
 * Invalidates one or more tags on a tag-capable `CacheStore`.
 */
export async function invalidateTags(store: CacheStore, tags: readonly string[]): Promise<void> {
  const invalidateTag = store.invalidateTag;
  if (!invalidateTag || tags.length === 0) return;
  const uniqueTags = new Set(tags);
  const writes = detachReads(store, { tags: uniqueTags });
  if (writes.length) await Promise.allSettled(writes);
  await Promise.all([...uniqueTags].map((tag) => invalidateTag.call(store, tag)));
}

/**
 * Each namespace occupies one escaped path segment. Only the first unescaped
 * colon separates the namespace path from user keys and tags.
 */
export function createNamespacedCache(store: CacheStore, namespace: string): CacheStore {
  const parent = namespaces.get(store);
  const root = parent?.store ?? store;
  const segment = encodeURIComponent(namespace);
  const prefix = parent ? `${parent.prefix.slice(0, -1)}/${segment}:` : `${segment}:`;
  const namespaceTag = `@voidmix:namespace:${prefix}`;
  const scope: Namespace = { store: root, prefix, tags: [...(parent?.tags ?? []), namespaceTag] };

  const mutate = (key: string, action: (key: string) => Promisable<void>) => {
    const fullKey = prefix + key;
    const writes = detachReads(root, { key: fullKey });
    return writes.length ? Promise.allSettled(writes).then(() => action(fullKey)) : action(fullKey);
  };

  const scoped: CacheStore = {
    get<T>(key: string) {
      return root.get<T>(prefix + key);
    },
    set<T>(key: string, value: T, options?: CacheSetOptions) {
      return mutate(key, (fullKey) =>
        root.set(fullKey, value, {
          ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
          tags: scopedTags(scope, options?.tags),
        }),
      );
    },
    delete(key: string) {
      return mutate(key, (fullKey) => root.delete(fullKey));
    },
    ...(root.invalidateTag
      ? {
          invalidateTag(tag: string) {
            return invalidateTags(root, [prefix + tag]);
          },
          clear() {
            return invalidateTags(root, [namespaceTag]);
          },
        }
      : {}),
  };
  namespaces.set(scoped, scope);
  return scoped;
}
