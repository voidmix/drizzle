export {
  isDbErrorCode,
  isRetryableDbError,
  normalizeDbError,
  VoidmixDbError,
  type DbErrorCode,
  type NormalizedDbError,
} from "./errors.js";
export {
  buildCursorPage,
  buildOffsetPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  type CursorPage,
  type LimitClampOptions,
  type OffsetPage,
} from "./pagination.js";
export { withDbRetry, type DbRetryOptions } from "./retry.js";
export {
  caseWhen,
  chunkArray,
  coalesce,
  computeSafeBatchSize,
  conflictUpdateColumns,
  lower,
  omitColumns,
  pickColumns,
  upper,
  whereAll,
  whereAny,
  type CaseWhenBranch,
  type TableColumnsMap,
} from "./sql.js";

export function firstOrNull<T>(rows: readonly T[]): T | null {
  return rows[0] ?? null;
}

export function assertSingleRow<T>(rows: readonly T[], message = "Expected exactly one row"): T {
  const first = rows[0];
  if (first === undefined) {
    throw new Error(message);
  }
  return first;
}

export function nowIso(nowMs: () => number = () => Date.now()): string {
  return new Date(nowMs()).toISOString();
}
