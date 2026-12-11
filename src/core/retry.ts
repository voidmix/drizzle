import type { Promisable } from "type-fest";
import { isRetryableDbError } from "./errors.js";

export interface DbRetryOptions {
  /** Maximum attempts including the initial try (default: 3). */
  maxAttempts?: number | undefined;
  /** Initial backoff delay in milliseconds (default: 40). */
  baseDelayMs?: number | undefined;
  /** Maximum backoff delay in milliseconds (default: 1000). */
  maxDelayMs?: number | undefined;
  /** Optional custom predicate; defaults to `isRetryableDbError`. */
  shouldRetry?: ((error: unknown, attempt: number) => boolean) | undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries transient database conflicts (PostgreSQL 40001/40P01, SQLite BUSY/LOCKED, transient disconnects)
 * with exponential backoff + jitter.
 */
export async function withDbRetry<T>(
  fn: (attempt: number) => Promisable<T>,
  options: DbRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 40);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 1000);
  const shouldRetry = options.shouldRetry ?? ((err) => isRetryableDbError(err));

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !shouldRetry(error, attempt)) {
        throw error;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
      await sleep(exp + jitter);
    }
  }
  throw lastError;
}
