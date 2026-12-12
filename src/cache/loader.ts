import type { Promisable } from "type-fest";

export interface BatchLoaderOptions<TKey, TValue> {
  /**
   * Batch fetcher invoked once per microtask tick with deduplicated keys.
   * Return either a `Map<TKey, TValue | null>` or an array aligned 1:1 with `keys`.
   */
  batchLoadFn: (
    keys: readonly TKey[],
  ) => Promisable<ReadonlyMap<TKey, TValue | null> | readonly (TValue | null | undefined)[]>;
  /** Maximum number of keys per batch invocation (default: 500). */
  maxBatchSize?: number | undefined;
  /** Optional bound across batches and microtask ticks (default: unlimited). */
  maxConcurrentBatches?: number | undefined;
  /** Defaults to Map key identity. Supply a serializer for value-based object keys. */
  cacheKeyFn?: ((key: TKey) => string) | undefined;
  /** Enable per-loader deduplication cache for the lifetime of the request (default: true). */
  cache?: boolean | undefined;
}

export interface BatchLoader<TKey, TValue> {
  /** Loads a single key, coalescing concurrent calls within the same microtask tick. */
  load(key: TKey): Promise<TValue | null>;
  /** Loads multiple keys in parallel, preserving order. */
  loadMany(keys: readonly TKey[]): Promise<(TValue | null)[]>;
  /** Pre-populates the request cache for a key. */
  prime(key: TKey, value: TValue | null): void;
  /** Evicts a single key from the request cache. */
  clear(key: TKey): void;
  /** Clears all cached entries in this loader. */
  clearAll(): void;
}

interface QueuedItem<TKey, TValue> {
  key: TKey;
  cacheKey: TKey | string;
  isCurrent: () => boolean;
  resolve: (value: TValue | null) => void;
  reject: (reason: unknown) => void;
}

/**
 * Request-scoped DataLoader-style microtask batcher & deduplicator.
 * Instantiate per HTTP / oRPC request to eliminate N+1 queries with zero cross-request staleness.
 */
export function createBatchLoader<TKey, TValue>(
  options: BatchLoaderOptions<TKey, TValue>,
): BatchLoader<TKey, TValue> {
  const maxBatchSize =
    options.maxBatchSize !== undefined && Number.isFinite(options.maxBatchSize)
      ? Math.max(1, Math.floor(options.maxBatchSize))
      : 500;
  const useCache = options.cache ?? true;
  const toCacheKey = options.cacheKeyFn ?? ((key: TKey) => key);
  const concurrency =
    options.maxConcurrentBatches !== undefined && Number.isFinite(options.maxConcurrentBatches)
      ? Math.max(1, Math.floor(options.maxConcurrentBatches))
      : Infinity;
  let active = 0;

  const cache = new Map<TKey | string, Promise<TValue | null>>();
  let queue: QueuedItem<TKey, TValue>[] = [];
  let scheduled = false;
  let head = 0;

  const dispatchBatch = async (batch: QueuedItem<TKey, TValue>[]) => {
    const keys = batch.map((item) => item.key);
    try {
      const result = await options.batchLoadFn(keys);
      if (result instanceof Map) {
        for (const item of batch) {
          item.resolve(result.get(item.key) ?? null);
        }
      } else {
        const list = result as readonly (TValue | null | undefined)[];
        if (list.length !== batch.length) {
          throw new Error(
            `BatchLoader batchLoadFn returned ${list.length} items for ${batch.length} keys.`,
          );
        }
        for (let i = 0; i < batch.length; i += 1) {
          batch[i]!.resolve(list[i] ?? null);
        }
      }
    } catch (error) {
      for (const item of batch) {
        if (useCache && item.isCurrent()) {
          cache.delete(item.cacheKey);
        }
        item.reject(error);
      }
    }
  };

  const flush = () => {
    scheduled = false;
    const end = queue.length;
    while (active < concurrency && head < end) {
      const batch = queue.slice(head, Math.min(end, head + maxBatchSize));
      head += batch.length;
      active++;
      void dispatchBatch(batch).finally(() => {
        active--;
        if (queue.length && !scheduled) flush();
      });
    }
    if (head * 2 >= queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
  };

  return {
    load(key: TKey): Promise<TValue | null> {
      const cacheKey = toCacheKey(key);
      if (useCache) {
        const hit = cache.get(cacheKey);
        if (hit) return hit;
      }

      const promise: Promise<TValue | null> = new Promise((resolve, reject) => {
        queue.push({
          key,
          cacheKey,
          resolve,
          reject,
          isCurrent: () => cache.get(cacheKey) === promise,
        });
      });
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }

      if (useCache) {
        cache.set(cacheKey, promise);
      }
      return promise;
    },

    loadMany(keys: readonly TKey[]): Promise<(TValue | null)[]> {
      return Promise.all(keys.map((key) => this.load(key)));
    },

    prime(key: TKey, value: TValue | null): void {
      if (!useCache) return;
      const cacheKey = toCacheKey(key);
      if (!cache.has(cacheKey)) {
        cache.set(cacheKey, Promise.resolve(value));
      }
    },

    clear(key: TKey): void {
      cache.delete(toCacheKey(key));
    },

    clearAll(): void {
      cache.clear();
    },
  };
}

/**
 * Convenience factory pairing `repo.findByIds` (or `pgFindByIds` / `sqliteFindByIds`)
 * with a request-scoped `BatchLoader`.
 *
 * Example: `const userLoader = createByIdLoader(usersRepo.findByIds, "id");`
 */
export function createByIdLoader<TId, TRow>(
  fetchByIds: (ids: readonly TId[]) => Promisable<readonly TRow[]>,
  getId: (keyof TRow & string) | ((row: TRow) => TId),
  options?: Omit<BatchLoaderOptions<TId, TRow>, "batchLoadFn">,
): BatchLoader<TId, TRow> {
  const extractId =
    typeof getId === "function" ? getId : (row: TRow) => row[getId] as unknown as TId;

  return createBatchLoader<TId, TRow>({
    ...options,
    async batchLoadFn(ids) {
      const rows = await fetchByIds(ids);
      const key = options?.cacheKeyFn ?? ((id: TId) => id);
      const map = new Map<TId | string, TRow>();
      for (const row of rows) map.set(key(extractId(row)), row);
      return ids.map((id) => map.get(key(id)));
    },
  });
}
