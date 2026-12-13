import {
  getTableColumns,
  type Column,
  type Table,
  type InferInsertModel,
  type InferSelectModel,
} from "drizzle-orm";
import { resolveTableColumnKey } from "../sql/columns.js";
import type { TableColumn } from "./contracts.js";

type KeyOf<T extends Table, C extends Column> = {
  [K in keyof T["_"]["columns"]]: T["_"]["columns"][K] extends C ? K : never;
}[keyof T["_"]["columns"]];
type Scalar = string | number | bigint;
export type PivotColumn<T extends Table> = TableColumn<T> & { _: { data: Scalar } };
export interface PivotOptions<O, R> {
  ownerColumn: O;
  relatedColumn: R;
}
export interface PivotChanges<I> {
  attached: I[];
  detached: I[];
  updated: I[];
}
type Action = "attach" | "detach" | "toggle" | "sync" | "syncWithoutDetaching";

const valid = (value: unknown) =>
  typeof value === "string" || typeof value === "bigint" || Number.isSafeInteger(value);

type RelationKey<T extends Table, R extends Column> = Extract<
  KeyOf<T, R>,
  keyof InferInsertModel<T>
>;
type Item<T extends Table, R extends Column> =
  | R["_"]["data"]
  | {
      [K in RelationKey<T, R>]: Partial<InferInsertModel<T>> &
        Required<Pick<InferInsertModel<T>, K>>;
    }[RelationKey<T, R>];
export type Pivot<T extends Table, O extends Column, R extends Column, Result> = Record<
  Action,
  (owner: O["_"]["data"], items: readonly Item<T, R>[]) => Result
>;
export function pivotPlan<
  T extends Table,
  O extends PivotColumn<T>,
  R extends PivotColumn<T>,
  Result,
>(
  table: T,
  { ownerColumn, relatedColumn }: PivotOptions<O, R>,
  execute: (
    owner: O["_"]["data"],
    diff: (existing: InferSelectModel<T>[]) => {
      changes: PivotChanges<R["_"]["data"]>;
      inserts: InferInsertModel<T>[];
      patches: { id: R["_"]["data"]; set: Record<string, unknown> }[];
    },
  ) => Result,
): Pivot<T, O, R, Result> {
  type Id = R["_"]["data"];
  const ownerKey = String(resolveTableColumnKey(table, ownerColumn));
  const relatedKey = String(resolveTableColumnKey(table, relatedColumn));
  if (ownerKey === relatedKey) throw new TypeError("Pivot columns must differ");
  const columns = getTableColumns(table);
  function operation(action: Action) {
    return (owner: O["_"]["data"], items: readonly Item<T, R>[]) => {
      if (!valid(owner) || !Array.isArray(items))
        throw new TypeError("Invalid pivot owner or items");
      const desired = new Map<Id, Record<string, unknown>>();
      for (const item of items) {
        const row: Record<string, unknown> =
          typeof item === "object" && item !== null ? { ...item } : { [relatedKey]: item };
        const id = row[relatedKey] as Id;
        if (!valid(id) || Object.hasOwn(row, ownerKey)) throw new TypeError("Invalid pivot item");
        for (const key of Object.keys(row))
          if (!Object.hasOwn(columns, key)) throw new TypeError("Unknown pivot column: " + key);
        desired.set(id, row);
      }
      return execute(owner, (existing) => {
        const current = new Map<Id, InferSelectModel<T>>(
          existing.map((row) => [Reflect.get(row, relatedKey), row]),
        );
        const changes: PivotChanges<Id> = { attached: [], detached: [], updated: [] };
        const inserts: InferInsertModel<T>[] = [];
        const patches: { id: Id; set: Record<string, unknown> }[] = [];
        if (action === "sync")
          for (const id of current.keys()) if (!desired.has(id)) changes.detached.push(id);
        for (const [id, row] of desired) {
          const prev = current.get(id);
          if (!prev) {
            if (action !== "detach") {
              changes.attached.push(id);
              inserts.push({ ...row, [ownerKey]: owner } as InferInsertModel<T>);
            }
          } else if (action === "detach" || action === "toggle") changes.detached.push(id);
          else if (action !== "attach") {
            const set = Object.fromEntries(
              Object.entries(row).filter(
                ([k, v]) =>
                  k !== relatedKey && v !== undefined && !Object.is(v, Reflect.get(prev, k)),
              ),
            );
            if (Object.keys(set).length) {
              patches.push({ id, set });
              changes.updated.push(id);
            }
          }
        }
        return { changes, inserts, patches };
      });
    };
  }
  return {
    attach: operation("attach"),
    detach: operation("detach"),
    toggle: operation("toggle"),
    sync: operation("sync"),
    syncWithoutDetaching: operation("syncWithoutDetaching"),
  };
}
