import { and, eq, type InferSelectModel } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  pivotPlan,
  type PivotOptions,
  type PivotColumn,
  type Pivot,
  type PivotChanges,
} from "../internal/pivot.js";
import { sqliteBatchInsert, sqliteDeleteByIds, type SqliteTransactionClient } from "./queries.js";
export function createSqlitePivot<
  T extends SQLiteTable,
  O extends PivotColumn<T>,
  R extends PivotColumn<T>,
>(
  client: SqliteTransactionClient,
  table: T,
  options: PivotOptions<O, R>,
): Pivot<T, O, R, PivotChanges<R["_"]["data"]>> {
  const { ownerColumn, relatedColumn } = options;
  return pivotPlan(table, options, (owner, diff) =>
    client.transaction(() => {
      const where = eq(ownerColumn, owner);
      const rows = client.db
        .select()
        .from(table as SQLiteTable)
        .where(where)
        .all() as unknown as InferSelectModel<T>[];
      const { changes, inserts, patches } = diff(rows);
      if (changes.detached.length)
        sqliteDeleteByIds(client, table, relatedColumn, changes.detached, { where });
      if (inserts.length) sqliteBatchInsert(client, table, inserts);
      for (const { id, set } of patches)
        client.db
          .update(table)
          .set(set as never)
          .where(and(where, eq(relatedColumn, id)))
          .run();
      return changes;
    }),
  );
}
