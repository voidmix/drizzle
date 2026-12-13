import {
  eq,
  getTableColumns,
  getTableName,
  isNull,
  or,
  sql,
  SQL,
  type Column,
  type Table,
  type SQLChunk,
} from "drizzle-orm";
import { DbNotFoundError, DbOptimisticLockError } from "../core/errors.js";
import { whereAll } from "../sql/expressions.js";
import type { createRepoHelpers } from "./lifecycle.js";
import { PG_SAFE_BIND_PARAMS, SQLITE_SAFE_BIND_PARAMS } from "./plans.js";

interface Patch {
  id: unknown;
  set: object;
  expectedVersion?: number;
}

interface Context<T extends Table> {
  table: T;
  options: {
    idColumn: Column;
    versionColumn?: Column | undefined;
    updatedAtColumn?: Column | undefined;
  };
  h: ReturnType<typeof createRepoHelpers<T>>;
}

const tuple = (cells: SQLChunk[]) => sql`(${sql.join(cells, sql`, `)})`;

// Both engines name the columns of an anonymous VALUES relation column1, column2, ...
function buildUpdate<T extends Table>(
  { table, options, h }: Context<T>,
  items: readonly Patch[],
  dialect: "pg" | "sqlite",
  keyOf: (id: unknown) => unknown,
) {
  const { idColumn, versionColumn } = options;
  const columns = getTableColumns(table) as Record<string, Column>;
  const alias = sql.identifier(
    getTableName(table).toLowerCase() === "__vm_patch" ? "__vm_rows" : "__vm_patch",
  );
  const patches = items.map(({ set, expectedVersion }) => {
    if (expectedVersion !== undefined) h.policy.validateVersion(expectedVersion);
    return h.stampUpdatedAt(set as Record<string, unknown>);
  });
  const keys = new Set(patches.flatMap(Object.keys));
  const types: SQLChunk[] = [];
  const fields: ((i: number) => SQLChunk)[] = [];
  function field(column: Column | undefined, value: (i: number) => SQLChunk) {
    // PostgreSQL infers untyped VALUES parameters as text. A nonmatching NULL row
    // supplies the table's exact types without embedding type names or querying it.
    if (dialect === "pg")
      types.push(column ? sql`(null::${table}).${sql.identifier(column.name)}` : sql`false`);
    fields.push(value);
    return sql`${alias}.${sql.identifier("column" + fields.length)}`;
  }
  const sourceId = field(idColumn, (i) => sql.param(items[i]!.id, idColumn));
  let where = eq(idColumn, sourceId);
  if (versionColumn && items.some((item) => item.expectedVersion !== undefined)) {
    const expected = field(versionColumn, (i) =>
      sql.param(items[i]!.expectedVersion ?? null, versionColumn),
    );
    where = whereAll(where, or(isNull(expected), eq(versionColumn, expected)))!;
  }
  const set: Record<string, SQL> = { ...h.policy.bump };
  for (const key of keys) {
    const column = columns[key]!;
    if (column === versionColumn) continue;
    const supplied = (patch: Record<string, unknown>) =>
      Object.hasOwn(patch, key) && patch[key] !== undefined;
    if (!patches.some(supplied)) continue;
    const value = field(column, (i) =>
      sql.param(supplied(patches[i]!) ? patches[i]![key] : null, column),
    );
    if (patches.every(supplied)) set[key] = value;
    else {
      // A missing field keeps its old value. An explicit null clears it.
      const present = field(undefined, (i) => (supplied(patches[i]!) ? sql`true` : sql`false`));
      set[key] = sql`case when ${present} then ${value} else ${column} end`;
    }
  }
  const rows = items.map((_, i) => tuple(fields.map((get) => get(i))));
  if (types.length) rows.unshift(tuple(types));
  return {
    set,
    from: sql`(values ${sql.join(rows, sql`, `)}) as ${alias}`,
    where: h.applySoftDeleteFilter(where),
    ordered<R extends object>(returned: R[]) {
      const byId = new Map(returned.map((row) => [keyOf(Reflect.get(row, h.idKey)), row]));
      return items.map(({ id, expectedVersion }) => {
        const row = byId.get(keyOf(id));
        if (row) return row;
        if (expectedVersion !== undefined) throw new DbOptimisticLockError();
        throw new DbNotFoundError(`Record not found for id "${String(id)}"`);
      });
    },
  };
}

export function* batchUpdatePlans<T extends Table, Item extends Patch>(
  ctx: Context<T>,
  items: readonly Item[],
  dialect: "pg" | "sqlite",
  sequential: boolean,
  chunkSize = 500,
) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1)
    throw new RangeError("Invalid batchUpdate chunkSize");
  const { table, options, h } = ctx;
  const columns = getTableColumns(table);
  const keyOf = (id: unknown) =>
    options.idColumn.columnType === "PgUUID" && typeof id === "string"
      ? id.replace(/[{}-]/g, "").toLowerCase()
      : id;
  // Leave room for the scope predicate and the optional version increment.
  const budget = dialect === "pg" ? PG_SAFE_BIND_PARAMS : SQLITE_SAFE_BIND_PARAMS;
  const overhead = 1 + Number(!!options.versionColumn) + Number(!!options.updatedAtColumn);
  if (sequential || chunkSize === 1 || Object.values(columns).some((col) => col.onUpdateFn)) {
    for (const item of items) yield { item };
    return;
  }
  let pending: Item[] = [];
  const ids = new Set<unknown>();
  const keys = new Set<string>();
  function flush() {
    const group = pending;
    pending = [];
    ids.clear();
    keys.clear();
    return group.length === 1 ? { item: group[0]! } : buildUpdate(ctx, group, dialect, keyOf);
  }
  for (const item of items) {
    const id = keyOf(item.id);
    const fields = Object.keys(item.set);
    const single =
      (typeof id !== "string" && typeof id !== "number" && typeof id !== "bigint") ||
      Object.hasOwn(item.set, h.idKey) ||
      fields.some(
        (key) => !Object.hasOwn(columns, key) || Reflect.get(item.set, key) instanceof SQL,
      ) ||
      (!options.updatedAtColumn &&
        !options.versionColumn &&
        !fields.some((key) => Reflect.get(item.set, key) !== undefined));
    if (single) {
      if (pending.length) yield flush();
      yield { item };
      continue;
    }
    // A target may match only once in UPDATE FROM. Split before a repeated ID so
    // the next patch sees its predecessor's version and returns its own snapshot.
    for (const key of fields) keys.add(key);
    if (
      pending.length &&
      (ids.has(id) ||
        pending.length >= chunkSize ||
        (keys.size + overhead) * (pending.length + 1) > budget)
    ) {
      yield flush();
      for (const key of fields) keys.add(key);
    }
    pending.push(item);
    ids.add(id);
  }
  if (pending.length) yield flush();
}
