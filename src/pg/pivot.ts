import { and, eq, getTableName, type InferSelectModel } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  pivotPlan,
  type PivotOptions,
  type PivotColumn,
  type Pivot,
  type PivotChanges,
} from "../internal/pivot.js";
import { pgBatchInsert, pgDeleteByIds, pgWithAdvisoryLock, type PgExecutor } from "./queries.js";
export function createPgPivot<
  T extends PgTable,
  O extends PivotColumn<T>,
  R extends PivotColumn<T>,
>(
  db: PgExecutor,
  table: T,
  options: PivotOptions<O, R>,
): Pivot<T, O, R, Promise<PivotChanges<R["_"]["data"]>>> {
  const { ownerColumn, relatedColumn } = options;
  return pivotPlan(table, options, (owner, diff) =>
    pgWithAdvisoryLock(db, "pivot:" + getTableName(table) + ":" + String(owner), async (tx) => {
      const where = eq(ownerColumn, owner);
      const rows = (await tx
        .select()
        .from(table as PgTable)
        .where(where)) as unknown as InferSelectModel<T>[];
      const { changes, inserts, patches } = diff(rows);
      if (changes.detached.length)
        await pgDeleteByIds(tx, table, relatedColumn, changes.detached, { where });
      if (inserts.length) await pgBatchInsert(tx, table, inserts);
      for (const { id, set } of patches)
        await tx
          .update(table)
          .set(set as never)
          .where(and(where, eq(relatedColumn, id)));
      return changes;
    }),
  );
}
