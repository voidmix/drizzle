import type { Table, InferInsertModel } from "drizzle-orm";

/** Deterministic per-factory sequence, shared by derived states. */
export function defineFactory<T extends Table>(
  table: T,
  generate: (ctx: { sequence: number; table: T }) => InferInsertModel<T>,
) {
  type Row = InferInsertModel<T>;
  let sequence = 0;
  function build(defaults: Partial<Row>) {
    const make = (override: Partial<Row> = {}): Row => ({
      ...generate({ sequence: ++sequence, table }),
      ...defaults,
      ...override,
    });
    function makeMany(count: number, override?: Partial<Row>) {
      if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid factory count");
      return Array.from({ length: count }, () => make(override));
    }
    return {
      make,
      makeMany,
      state: (patch: Partial<Row>) => build({ ...defaults, ...patch }),
      create<R>(repo: { insert(row: Row): R }, override?: Partial<Row>) {
        return repo.insert(make(override));
      },
      createMany<R>(repo: { batchInsert(rows: Row[]): R }, count: number, override?: Partial<Row>) {
        return repo.batchInsert(makeMany(count, override));
      },
    };
  }
  return build({});
}

export function defineSeeder<Db, Result>(seed: (db: Db) => Result) {
  return { run: seed };
}

/** Verify a row count through the same repository view used by the application. */
export async function assertRowCount(
  repo: { count(): number | Promise<number> },
  expected: number,
) {
  const actual = await repo.count();
  if (actual !== expected) throw new Error("Expected " + expected + " rows, found " + actual);
}
