import { createMemoryCache } from "../cache/memory.js";

/** Each debugger owns a separate formatter per dialect. Only statement text is retained. */
export function createLogFormatter(
  format: (sql: string) => string,
  cacheSize: number,
  maxLength: number,
) {
  const cache =
    cacheSize > 0 ? createMemoryCache({ maxEntries: cacheSize, defaultTtlMs: 0 }) : undefined;
  return (sql: string) => {
    if (sql.length > maxLength) return sql;
    const cached = cache?.get<string>(sql);
    if (cached !== undefined) return cached;
    const formatted = format(sql);
    cache?.set(sql, formatted);
    return formatted;
  };
}
