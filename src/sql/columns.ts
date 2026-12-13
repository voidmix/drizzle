import {
  getTableColumns,
  sql,
  type Column,
  type InferInsertModel,
  type SQL,
  type Table,
} from "drizzle-orm";
import type { Simplify } from "type-fest";

export type TableColumnsMap<TTable extends Table> = TTable["_"]["columns"];

/**
 * Returns a column selection object omitting the specified keys (e.g. `passwordHash`).
 */
export function omitColumns<
  TTable extends Table,
  const TKeys extends readonly (keyof TableColumnsMap<TTable>)[],
>(table: TTable, keys: TKeys): Simplify<Omit<TableColumnsMap<TTable>, TKeys[number]>> {
  const excluded = new Set<PropertyKey>(keys);
  const columns = getTableColumns(table) as Record<string, Column>;
  const result: Record<string, Column> = {};
  for (const [key, col] of Object.entries(columns)) {
    if (!excluded.has(key)) {
      result[key] = col;
    }
  }
  return result as Simplify<Omit<TableColumnsMap<TTable>, TKeys[number]>>;
}

/**
 * Returns a column selection object keeping only the specified keys.
 */
export function pickColumns<
  TTable extends Table,
  const TKeys extends readonly (keyof TableColumnsMap<TTable>)[],
>(table: TTable, keys: TKeys): Simplify<Pick<TableColumnsMap<TTable>, TKeys[number]>> {
  const columns = getTableColumns(table) as Record<string, Column>;
  const result: Record<string, Column> = {};
  for (const key of keys) {
    const col = columns[key as string];
    if (col) {
      result[key as string] = col;
    }
  }
  return result as Simplify<Pick<TableColumnsMap<TTable>, TKeys[number]>>;
}

/**
 * Resolves the JS property key in `table` for a given Drizzle `Column` reference.
 */
export function resolveTableColumnKey<TTable extends Table>(
  table: TTable,
  column: Column,
): keyof TableColumnsMap<TTable> {
  const columns = getTableColumns(table) as Record<string, Column>;
  if (Object.hasOwn(columns, column.name) && columns[column.name] === column) return column.name;
  for (const key of Object.keys(columns)) {
    if (columns[key] === column) {
      return key as keyof TableColumnsMap<TTable>;
    }
  }
  throw new Error(`Column "${column.name}" does not belong to the provided table.`);
}

/**
 * Generates an `onConflictDoUpdate({ set })` object updating writable columns except `excludeKeys`
 * using `excluded."<column_name>"`. Works for both PostgreSQL and SQLite.
 */
export function conflictUpdateColumns<
  TTable extends Table,
  const TExclude extends readonly (keyof TableColumnsMap<TTable>)[] = readonly [],
>(
  table: TTable,
  excludeKeys: TExclude = [] as unknown as TExclude,
): Record<Exclude<keyof InferInsertModel<TTable>, TExclude[number]>, SQL> {
  const excluded = new Set<PropertyKey>(excludeKeys);
  const columns = getTableColumns(table) as Record<string, Column>;
  const set: Record<string, SQL> = {};
  for (const [key, col] of Object.entries(columns)) {
    if (excluded.has(key) || col.generated || col.generatedIdentity?.type === "always") continue;
    if (col.name.includes("\0")) {
      throw new Error(`Invalid NUL byte in column name "${col.name}"`);
    }
    const escapedName = col.name.replaceAll('"', '""');
    set[key] = sql.raw(`excluded."${escapedName}"`);
  }
  return set as Record<Exclude<keyof InferInsertModel<TTable>, TExclude[number]>, SQL>;
}
