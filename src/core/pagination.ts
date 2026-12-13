import type { JsonPrimitive } from "type-fest";

export type CursorPayload = Record<string, JsonPrimitive>;

export interface LimitClampOptions {
  defaultLimit?: number | undefined;
  minLimit?: number | undefined;
  maxLimit?: number | undefined;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
  prevCursor?: string | null;
  hasMore: boolean;
}

export interface OffsetPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
}

export function clampLimit(limit: number | undefined, options: LimitClampOptions = {}): number {
  const defaultLimit = options.defaultLimit ?? 25;
  const minLimit = options.minLimit ?? 1;
  const maxLimit = options.maxLimit ?? 100;
  if (limit === undefined || !Number.isFinite(limit)) return defaultLimit;
  const floored = Math.floor(limit);
  return Math.min(maxLimit, Math.max(minLimit, floored));
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor<T extends CursorPayload = CursorPayload>(
  cursor: string | null | undefined,
): T | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

/**
 * Slices a `limit + 1` query result into a typed cursor page.
 * Query with `.limit(limit + 1)` and pass the fetched rows here.
 */
export function buildCursorPage<T>(
  rowsPlusOne: readonly T[],
  limit: number,
  getCursor: (item: T) => string,
): CursorPage<T> {
  const hasMore = rowsPlusOne.length > limit;
  const items = hasMore ? rowsPlusOne.slice(0, limit) : [...rowsPlusOne];
  const lastItem = items.at(-1);
  return {
    items,
    nextCursor: hasMore && items.length > 0 ? getCursor(lastItem as T) : null,
    hasMore,
  };
}

export function buildOffsetPage<T>(
  items: readonly T[],
  options: { page: number; pageSize: number; total: number },
): OffsetPage<T> {
  const pageSize = Math.max(1, Math.floor(options.pageSize));
  const page = Math.max(1, Math.floor(options.page));
  const total = Math.max(0, Math.floor(options.total));
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  return {
    items: [...items],
    page,
    pageSize,
    total,
    totalPages,
    hasNext: page < totalPages,
    hasPrev: page > 1,
  };
}
