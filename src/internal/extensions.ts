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

export function requireFound<T>(record: T | null, message: string): T {
  if (!record) throw new DbNotFoundError(message);
  return record;
}
