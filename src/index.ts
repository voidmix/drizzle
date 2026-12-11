export {
  DbNotFoundError,
  isDbErrorCode,
  isNotFoundError,
  isRetryableDbError,
  normalizeDbError,
  orThrow,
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
  abs,
  buildKeysetCursor,
  caseWhen,
  ceil,
  chunkArray,
  coalesce,
  computeSafeBatchSize,
  concatWithSeparator,
  conflictUpdateColumns,
  currentDate,
  currentTime,
  currentTimestamp,
  extractKeysetCursor,
  floor,
  length,
  literal,
  lower,
  mod,
  nest,
  nullif,
  omitColumns,
  pickColumns,
  power,
  resolveTableColumnKey,
  round,
  sqrt,
  substring,
  toSql,
  trim,
  upper,
  whereAll,
  whereAny,
  type CaseWhenBranch,
  type CompiledSql,
  type KeysetColumnSpec,
  type SortDirection,
  type SqlCompilable,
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
