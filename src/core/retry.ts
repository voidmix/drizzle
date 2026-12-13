import type { Promisable } from "type-fest";
import { isRetryableDbError } from "./errors.js";

export interface DbRetryOptions {
  /** Fires before sleeping for the next attempt. */
  onRetry?: (event: { attempt: number; delayMs: number; error: unknown }) => void;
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

const positiveInt = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;

/**
 * Retries transient database conflicts (PostgreSQL 40001/40P01, SQLite BUSY/LOCKED, transient disconnects)
 * with exponential backoff + jitter.
 */
export async function withDbRetry<T>(
  fn: (attempt: number) => Promisable<T>,
  options: DbRetryOptions = {},
): Promise<T> {
  const maxAttempts = positiveInt(options.maxAttempts, 3);
  const baseDelayMs = positiveInt(options.baseDelayMs, 40);
  const maxDelayMs = positiveInt(options.maxDelayMs, 1000);
  const shouldRetry = options.shouldRetry ?? ((err) => isRetryableDbError(err));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error, attempt)) {
        throw error;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
      const delayMs = Math.min(maxDelayMs, exp + jitter);
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}
