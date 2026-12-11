export function firstOrNull<T>(rows: readonly T[]): T | null {
  return rows[0] ?? null;
}

export function assertSingleRow<T>(rows: readonly T[], message = "Expected exactly one row"): T {
  const first = rows[0];
  if (first === undefined) {
    throw new Error(message);
  }
  return first;
}

export function nowIso(nowMs: () => number = () => Date.now()): string {
  return new Date(nowMs()).toISOString();
}

/**
 * Extracts the driver-native affected row count from Drizzle `UPDATE` / `DELETE` results
 * without requiring a `RETURNING` clause (`node:sqlite` `changes`, `postgres.js` `count`,
 * `PGlite` `affectedRows`, and `node-postgres` `rowCount`).
 */
export function extractAffectedRowCount(result: unknown): number {
  if (result === null || result === undefined) return 0;
  if (typeof result === "object") {
    const obj = result as {
      changes?: unknown;
      rowCount?: unknown;
      affectedRows?: unknown;
      count?: unknown;
    };
    if (typeof obj.changes === "number" || typeof obj.changes === "bigint") {
      return Number(obj.changes);
    }
    if (typeof obj.rowCount === "number") return obj.rowCount;
    if (typeof obj.affectedRows === "number") return obj.affectedRows;
    if (typeof obj.count === "number") return obj.count;
  }
  if (Array.isArray(result)) return result.length;
  return 0;
}
