import type { Promisable } from "type-fest";

export type DbErrorCode =
  | "UNIQUE_VIOLATION"
  | "FOREIGN_KEY_VIOLATION"
  | "NOT_NULL_VIOLATION"
  | "CHECK_VIOLATION"
  | "SERIALIZATION_FAILURE"
  | "DEADLOCK"
  | "BUSY"
  | "CONNECTION_ERROR"
  | "UNKNOWN";

export interface NormalizedDbError {
  code: DbErrorCode;
  dialect: "postgresql" | "sqlite" | "unknown";
  message: string;
  constraint?: string;
  detail?: string;
  retryable: boolean;
  rawCode?: string;
  cause: unknown;
}

export class VoidmixDbError extends Error {
  readonly code: DbErrorCode;
  readonly dialect: NormalizedDbError["dialect"];
  readonly constraint?: string;
  readonly detail?: string;
  readonly retryable: boolean;
  readonly rawCode?: string;

  constructor(normalized: NormalizedDbError) {
    super(normalized.message, { cause: normalized.cause });
    this.name = "VoidmixDbError";
    this.code = normalized.code;
    this.dialect = normalized.dialect;
    if (normalized.constraint !== undefined) this.constraint = normalized.constraint;
    if (normalized.detail !== undefined) this.detail = normalized.detail;
    this.retryable = normalized.retryable;
    if (normalized.rawCode !== undefined) this.rawCode = normalized.rawCode;
  }
}

export class DbNotFoundError extends Error {
  readonly code = "NOT_FOUND" as const;
  readonly entity?: string;

  constructor(message = "Record not found", options?: { entity?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DbNotFoundError";
    if (options?.entity !== undefined) this.entity = options.entity;
  }
}

export function isNotFoundError(error: unknown): error is DbNotFoundError {
  return error instanceof DbNotFoundError;
}

function buildNotFoundError(error?: string | (() => Error)): Error {
  return typeof error === "function" ? error() : new DbNotFoundError(error ?? "Record not found");
}

/**
 * Unwraps a nullable value or Promise, throwing `DbNotFoundError` (or a custom error)
 * when the value is `null` or `undefined`.
 */
export function orThrow<T>(
  value: Promise<T | null | undefined>,
  error?: string | (() => Error),
): Promise<T>;
export function orThrow<T>(value: T | null | undefined, error?: string | (() => Error)): T;
export function orThrow<T>(
  value: Promisable<T | null | undefined>,
  error?: string | (() => Error),
): Promisable<T> {
  if (
    value !== null &&
    typeof value === "object" &&
    "then" in value &&
    typeof value.then === "function"
  ) {
    return (value as Promise<T | null | undefined>).then((resolved) => {
      if (resolved === null || resolved === undefined) throw buildNotFoundError(error);
      return resolved;
    });
  }
  if (value === null || value === undefined) throw buildNotFoundError(error);
  return value as T;
}

interface RawDriverErrorLike {
  code?: unknown;
  errcode?: unknown;
  errstr?: unknown;
  constraint?: unknown;
  constraint_name?: unknown;
  detail?: unknown;
  message?: unknown;
  cause?: unknown;
}

function hasDriverCode(obj: RawDriverErrorLike): boolean {
  return (
    typeof obj.code === "string" ||
    typeof obj.errcode === "number" ||
    typeof obj.errstr === "string"
  );
}

function unwrapDriverError(error: unknown): RawDriverErrorLike {
  let current = error;
  for (let depth = 0; depth < 6; depth += 1) {
    if (!current || typeof current !== "object") break;
    const obj = current as RawDriverErrorLike;
    if (hasDriverCode(obj)) {
      if (
        obj.cause &&
        typeof obj.cause === "object" &&
        hasDriverCode(obj.cause as RawDriverErrorLike)
      ) {
        current = obj.cause;
        continue;
      }
      return obj;
    }
    if (!obj.cause) return obj;
    current = obj.cause;
  }
  return current && typeof current === "object" ? (current as RawDriverErrorLike) : {};
}

const PG_CODE_MAP: Readonly<Record<string, { code: DbErrorCode; retryable: boolean }>> = {
  "23505": { code: "UNIQUE_VIOLATION", retryable: false },
  "23503": { code: "FOREIGN_KEY_VIOLATION", retryable: false },
  "23502": { code: "NOT_NULL_VIOLATION", retryable: false },
  "23514": { code: "CHECK_VIOLATION", retryable: false },
  "40001": { code: "SERIALIZATION_FAILURE", retryable: true },
  "40P01": { code: "DEADLOCK", retryable: true },
};

const PG_CONNECTION_CODES = new Set([
  "53300",
  "57P01",
  "57P03",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
]);

const SQLITE_ERROR_RULES: ReadonlyArray<{
  code: DbErrorCode;
  retryable: boolean;
  patterns: readonly string[];
}> = [
  {
    code: "UNIQUE_VIOLATION",
    retryable: false,
    patterns: [
      "UNIQUE constraint failed",
      "PRIMARY KEY constraint failed",
      "SQLITE_CONSTRAINT_UNIQUE",
      "SQLITE_CONSTRAINT_PRIMARYKEY",
    ],
  },
  {
    code: "FOREIGN_KEY_VIOLATION",
    retryable: false,
    patterns: ["FOREIGN KEY constraint failed", "SQLITE_CONSTRAINT_FOREIGNKEY"],
  },
  {
    code: "NOT_NULL_VIOLATION",
    retryable: false,
    patterns: ["NOT NULL constraint failed", "SQLITE_CONSTRAINT_NOTNULL"],
  },
  {
    code: "CHECK_VIOLATION",
    retryable: false,
    patterns: ["CHECK constraint failed", "SQLITE_CONSTRAINT_CHECK"],
  },
  {
    code: "BUSY",
    retryable: true,
    patterns: ["database is locked", "SQLITE_BUSY", "SQLITE_LOCKED"],
  },
];

/**
 * Normalizes PostgreSQL (postgres.js / PGlite) and SQLite (node:sqlite) driver errors,
 * unwrapping Drizzle's `DrizzleQueryError` cause chain automatically.
 */
export function normalizeDbError(error: unknown): NormalizedDbError {
  if (error instanceof VoidmixDbError) {
    return {
      code: error.code,
      dialect: error.dialect,
      message: error.message,
      ...(error.constraint ? { constraint: error.constraint } : {}),
      ...(error.detail ? { detail: error.detail } : {}),
      retryable: error.retryable,
      ...(error.rawCode ? { rawCode: error.rawCode } : {}),
      cause: error.cause ?? error,
    };
  }

  const raw = unwrapDriverError(error);
  const message =
    typeof raw.message === "string"
      ? raw.message
      : error instanceof Error
        ? error.message
        : String(error);
  const rawCode = typeof raw.code === "string" ? raw.code : undefined;
  const constraint =
    typeof raw.constraint_name === "string"
      ? raw.constraint_name
      : typeof raw.constraint === "string"
        ? raw.constraint
        : undefined;
  const detail = typeof raw.detail === "string" ? raw.detail : undefined;

  if (rawCode && Object.hasOwn(PG_CODE_MAP, rawCode)) {
    const mapped = PG_CODE_MAP[rawCode]!;
    return {
      code: mapped.code,
      dialect: "postgresql",
      message,
      ...(constraint ? { constraint } : {}),
      ...(detail ? { detail } : {}),
      retryable: mapped.retryable,
      rawCode,
      cause: error,
    };
  }

  if (rawCode && (rawCode.startsWith("08") || PG_CONNECTION_CODES.has(rawCode))) {
    return {
      code: "CONNECTION_ERROR",
      dialect: "postgresql",
      message,
      retryable: true,
      rawCode,
      cause: error,
    };
  }

  const errstr = typeof raw.errstr === "string" ? raw.errstr : "";
  const combinedSqlite = `${rawCode ?? ""} ${errstr} ${message}`;
  if (
    rawCode === "ERR_SQLITE_ERROR" ||
    typeof raw.errcode === "number" ||
    combinedSqlite.includes("SQLITE_")
  ) {
    const matched = SQLITE_ERROR_RULES.find((rule) =>
      rule.patterns.some((pattern) => combinedSqlite.includes(pattern)),
    );
    return {
      code: matched?.code ?? "UNKNOWN",
      dialect: "sqlite",
      message,
      retryable: matched?.retryable ?? false,
      rawCode:
        errstr || rawCode || (typeof raw.errcode === "number" ? String(raw.errcode) : "SQLITE"),
      cause: error,
    };
  }

  return {
    code: "UNKNOWN",
    dialect: "unknown",
    message,
    retryable: false,
    ...(rawCode ? { rawCode } : {}),
    cause: error,
  };
}

export function isDbErrorCode(error: unknown, code: DbErrorCode): boolean {
  return normalizeDbError(error).code === code;
}

export function isRetryableDbError(error: unknown): boolean {
  return normalizeDbError(error).retryable;
}
