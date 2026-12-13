import { DbNotFoundError } from "../core/errors.js";
export function applyRepoExtensions<TBase extends object, TExtra extends Record<string, unknown>>(
  base: TBase,
  extensions: ReadonlyArray<(base: never) => Record<string, unknown>>,
): TBase & TExtra {
  let combined = base as TBase & Record<string, unknown>;
  for (const ext of extensions) {
    combined = Object.assign(combined, ext(combined as never));
  }
  return combined as TBase & TExtra;
}

export type Extended<Base, Extra> = Base & {
  [K in keyof Extra]: Extra[K] extends (...args: infer A) => infer R
    ? R extends Base
      ? (...args: A) => Extended<Base, Extra>
      : Extra[K]
    : Extra[K];
};
export function soleRow<T>(rows: T[]) {
  if (rows.length > 1) throw new RangeError("Expected exactly one record, found multiple");
  return requireFound(rows[0] ?? null, "Record not found");
}
export function requireFound<T>(record: T | null, message: string): T {
  if (!record) throw new DbNotFoundError(message);
  return record;
}
