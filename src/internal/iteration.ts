import { asc, desc, gt, lt, type Column, type SQL } from "drizzle-orm";
import { whereAll } from "../sql/expressions.js";
import { requireWriteWhere } from "./plans.js";
export interface WalkOptions {
  where?: SQL | undefined;
  chunkSize?: number | undefined;
  direction?: "asc" | "desc";
  maxRows?: number | undefined;
}
export interface PruneOptions extends WalkOptions {
  where: SQL;
  dryRun?: boolean;
}
export function pruneOptions(options: PruneOptions) {
  requireWriteWhere(options.where);
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean")
    throw new TypeError("Invalid dryRun");
  return { ...options, chunkSize: options.chunkSize ?? 500 };
}

export function walkPlan(column: Column, key: PropertyKey, options: WalkOptions) {
  const size = options.chunkSize ?? 500;
  let remaining = options.maxRows ?? Number.MAX_SAFE_INTEGER;
  if (
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 10000 ||
    !Number.isSafeInteger(remaining) ||
    remaining < 0
  )
    throw new RangeError("Invalid chunkSize or maxRows");
  const reverse = options.direction === "desc";
  const orderBy = reverse ? desc(column) : asc(column);
  let after: SQL | undefined;
  return {
    next: () =>
      remaining > 0
        ? { where: whereAll(options.where, after), limit: Math.min(size, remaining), orderBy }
        : null,
    advance(rows: readonly object[]) {
      if (rows.length < size) remaining = 0;
      else remaining -= rows.length;
      if (remaining > 0) {
        const last = Reflect.get(rows.at(-1)!, key);
        if (last === null || last === undefined)
          throw new TypeError("Traversal requires a non-null unique ID");
        after = reverse ? lt(column, last) : gt(column, last);
      }
    },
  };
}

/** Resolve dynamic conditions separately on each preview and actual execution. */
export function definePruner<R>(
  repo: { prune(options: PruneOptions): R },
  options: Omit<PruneOptions, "where" | "dryRun"> & { where: SQL | (() => SQL) },
) {
  const run = (dryRun: boolean) =>
    repo.prune({
      ...options,
      where: typeof options.where === "function" ? options.where() : options.where,
      dryRun,
    });
  return { preview: () => run(true), run: () => run(false) };
}
