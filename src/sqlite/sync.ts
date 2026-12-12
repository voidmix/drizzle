/** Reject native async callbacks before they can schedule work outside the transaction. */
export function runSync<T, Args extends unknown[]>(fn: (...args: Args) => T, ...args: Args): T {
  const message = "SQLite transactions require a synchronous callback";
  if (Object.prototype.toString.call(fn) === "[object AsyncFunction]") throw new TypeError(message);
  const value = fn(...args);
  if (
    value !== null &&
    value !== undefined &&
    typeof (value as { then?: unknown }).then === "function"
  ) {
    // A rejected Promise must not surface as an unhandled rejection after rollback.
    if (value instanceof Promise) void value.catch(() => {});
    throw new TypeError(message);
  }
  return value;
}
