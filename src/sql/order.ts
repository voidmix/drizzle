import { asc, desc, type Column, type SQL } from "drizzle-orm";
import type { SortDirection } from "./cursor.js";

export type SortInputItem =
  | string
  | {
      field: string;
      direction?: SortDirection;
    };

export interface ResolveOrderByOptions {
  /** Fallback `ORDER BY` expressions used when input is empty or contains no allowed columns. */
  fallback?: SQL | readonly SQL[] | undefined;
  /** When true, throws an Error on unknown/unlisted sort fields instead of ignoring them (default: false). */
  strict?: boolean | undefined;
}

function parseSortItem(item: SortInputItem): { field: string; direction: SortDirection } | null {
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("-")) {
      const field = trimmed.slice(1).trim();
      return field ? { field, direction: "desc" } : null;
    }
    if (trimmed.startsWith("+")) {
      const field = trimmed.slice(1).trim();
      return field ? { field, direction: "asc" } : null;
    }
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx > 0) {
      const field = trimmed.slice(0, colonIdx).trim();
      const rawDir = trimmed
        .slice(colonIdx + 1)
        .trim()
        .toLowerCase();
      if (rawDir === "asc" || rawDir === "desc") {
        return field ? { field, direction: rawDir } : null;
      }
    }
    return { field: trimmed, direction: "asc" };
  }

  if (!item || typeof item !== "object" || typeof item.field !== "string") return null;
  if (item.direction !== undefined && item.direction !== "asc" && item.direction !== "desc")
    return null;
  const field = item.field.trim();
  if (!field) return null;
  const direction: SortDirection = item.direction === "desc" ? "desc" : "asc";
  return { field, direction };
}

/**
 * Safely resolves untrusted client sort inputs (e.g. `"-createdAt"`, `"score:desc"`, or `{ field, direction }`)
 * against a strict whitelist of Drizzle columns. Eliminates dynamic `ORDER BY` SQL injection.
 */
export function resolveOrderBy<TColumns extends Readonly<Record<string, Column | SQL>>>(
  allowedColumns: TColumns,
  input: SortInputItem | readonly SortInputItem[] | null | undefined,
  options: ResolveOrderByOptions = {},
): SQL[] {
  const fallbackList = options.fallback
    ? Array.isArray(options.fallback)
      ? [...options.fallback]
      : [options.fallback as SQL]
    : [];

  if (input === null || input === undefined) {
    return fallbackList;
  }

  const items = Array.isArray(input) ? input : [input];
  const resolved: SQL[] = [];

  for (const rawItem of items) {
    const parsed = parseSortItem(rawItem);
    if (!parsed) {
      if (options.strict) throw new TypeError("Invalid sort field or direction.");
      continue;
    }
    if (!Object.hasOwn(allowedColumns, parsed.field)) {
      if (options.strict) {
        throw new Error(`Sort field "${parsed.field}" is not allowed.`);
      }
      continue;
    }
    const col = allowedColumns[parsed.field]!;
    resolved.push(parsed.direction === "desc" ? desc(col) : asc(col));
  }

  return resolved.length > 0 ? resolved : fallbackList;
}
