import type { SyncResult } from "./queries.js";
import { runSync } from "./sync.js";
export function createTransaction(raw: {
  exec(sql: string): void;
  readonly isTransaction?: boolean;
}) {
  let txDepth = 0;
  return function transaction<T>(fn: () => SyncResult<T>): T {
    const savepoint = txDepth > 0 ? `sp_${txDepth}` : undefined;
    raw.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    txDepth += 1;
    try {
      const result = runSync(fn);
      raw.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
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
      txDepth -= 1;
    }
  };
}
