import { eq, getTableColumns, type Column, type SQL, type Table } from "drizzle-orm";
import { resolveTableColumnKey } from "../sql/columns.js";
import { increment, whereAll } from "../sql/expressions.js";
import type { DialectRepositoryOptions } from "./contracts.js";

export function writePolicy<T extends Table>(
  table: T,
  options: DialectRepositoryOptions<T, Column, Column>,
) {
  const columns = getTableColumns(table) as Record<string, Column>;
  const version = options.versionColumn;
  if (
    version &&
    (!version.notNull ||
      [
        options.idColumn,
        options.createdAtColumn,
        options.updatedAtColumn,
        options.deletedAtColumn,
      ].includes(version))
  )
    throw new TypeError("versionColumn must be a separate non-null numeric column");
  const versionKey = version && resolveTableColumnKey(table, version);
  const allowed = (input: readonly PropertyKey[] | undefined) => {
    if (input === undefined) return;
    const set = new Set(input);
    for (const key of set)
      if (!Object.hasOwn(columns, key))
        throw new TypeError("Unknown writable field: " + String(key));
    return set;
  };
  const insert = allowed(options.writable?.insert);
  const update = allowed(options.writable?.update);
  const validate = (row: object, mode: "insert" | "update") => {
    const set = mode === "insert" ? insert : update;
    if (!set && (mode === "insert" || !version)) return;
    for (const key of Object.keys(row)) {
      if ((set && !set.has(key)) || (mode === "update" && key === versionKey))
        throw new TypeError("Field is not writable on " + mode + ": " + key);
    }
  };
  const lookup = (match: Record<string, unknown>, values: object) => {
    const entries = Object.entries(match);
    if (!entries.length) throw new TypeError("A unique lookup key is required");
    const target = entries.map(([key, value]) => {
      if (
        !Object.hasOwn(columns, key) ||
        value === null ||
        value === undefined ||
        Object.hasOwn(values, key)
      )
        throw new TypeError("Invalid or overlapping lookup key: " + key);
      return columns[key]!;
    });
    return { target, row: { ...values, ...match } };
  };
  function validateVersion(expected: number) {
    if (!version || !Number.isSafeInteger(expected))
      throw new TypeError("expectedVersion requires versionColumn and an integer");
    return version;
  }
  function condition(where: SQL, expected?: number) {
    if (expected === undefined) return where;
    return whereAll(where, eq(validateVersion(expected), expected))!;
  }
  const bump = version && versionKey ? { [versionKey]: increment(version) } : {};
  return {
    copy(row: object, overrides: object) {
      const skipCopy = new Set<Column | undefined>([
        options.idColumn,
        options.createdAtColumn,
        options.updatedAtColumn,
        options.deletedAtColumn,
        version,
      ]);
      const entries = Object.entries(row).filter(([key]) => {
        const col = columns[key]!;
        return (
          !skipCopy.has(col) &&
          !col.generated &&
          !col.generatedIdentity &&
          (!insert || insert.has(key))
        );
      });
      return { ...Object.fromEntries(entries), ...overrides };
    },
    validate,
    validateVersion,
    lookup,
    condition,
    bump,
    excluded: update ? Object.keys(columns).filter((k) => !update.has(k)) : [],
  };
}
