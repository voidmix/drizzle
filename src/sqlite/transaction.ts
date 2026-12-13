import { beginEffects, type CommitContext } from "../internal/effects.js";
import type { SyncResult } from "./queries.js";
import { runSync } from "./sync.js";
export function createTransaction(
  raw: {
    exec(sql: string): void;
    readonly isTransaction?: boolean;
  },
  executor: object,
) {
  let txDepth = 0;
  return function transaction<T>(fn: (ctx: CommitContext) => SyncResult<T>): T {
    const savepoint = txDepth > 0 ? `sp_${txDepth}` : undefined;
    raw.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    txDepth += 1;
    const effects = beginEffects(executor);
    let result: T;
    try {
      result = runSync(fn, effects.context);
      raw.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
    } catch (error) {
      // ON CONFLICT ROLLBACK may have already ended the entire transaction.
      if (raw.isTransaction === false) throw error;
      if (savepoint) {
        raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        raw.exec("ROLLBACK");
      }
      throw error;
    } finally {
      effects.close();
      txDepth -= 1;
    }
    const errors: unknown[] = [];
    for (const callback of effects.pending) {
      if (effects.parent) effects.parent.afterCommit(callback);
      else
        try {
          runSync(callback);
        } catch (error) {
          errors.push(error);
        }
    }
    if (errors.length)
      throw new AggregateError(errors, "Transaction committed but afterCommit failed");
    return result;
  };
}
