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
