import { sql, type AnyRelations } from "drizzle-orm";
import type {
  PgAsyncDatabase,
  PgAsyncTransaction,
  PgQueryResultHKT,
  PgTransactionConfig,
} from "drizzle-orm/pg-core";
import { normalizeDbError } from "../core/errors.js";
import { withDbRetry, type DbRetryOptions } from "../core/retry.js";
import { beginEffects, flushEffects, type CommitContext } from "../internal/effects.js";

export interface PgTransactionOptions extends DbRetryOptions {
  isolationLevel?: PgTransactionConfig["isolationLevel"];
  accessMode?: PgTransactionConfig["accessMode"];
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
}

function timeout(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError("Invalid transaction timeout");
  return String(value);
}

export async function runTransaction<T, R extends AnyRelations, Q extends PgQueryResultHKT>(
  db: PgAsyncDatabase<Q, R>,
  fn: (tx: PgAsyncTransaction<Q, R>, ctx: CommitContext) => Promise<T>,
  options: PgTransactionOptions = {},
) {
  const { accessMode, isolationLevel, statementTimeoutMs, lockTimeoutMs } = options;
  const { result, pending } = await withDbRetry(
    () =>
      db.transaction(
        async (tx) => {
          if (statementTimeoutMs !== undefined)
            await tx.execute(
              sql`select set_config('statement_timeout',${timeout(statementTimeoutMs)},true)`,
            );
          if (lockTimeoutMs !== undefined)
            await tx.execute(sql`select set_config('lock_timeout',${timeout(lockTimeoutMs)},true)`);
          const effects = beginEffects(tx);
          try {
            return { result: await fn(tx, effects.context), pending: effects.pending };
          } finally {
            effects.close();
          }
        },
        { accessMode, isolationLevel },
      ),
    {
      ...options,
      // A disconnect may happen after COMMIT. Only replay known rollbacks by default.
      shouldRetry:
        options.shouldRetry ??
        ((error) => {
          const { code } = normalizeDbError(error);
          return code === "SERIALIZATION_FAILURE" || code === "DEADLOCK";
        }),
    },
  );
  // Post-commit failures must never enter the retry loop.
  await flushEffects(pending);
  return result;
}
