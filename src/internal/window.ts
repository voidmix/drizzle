import type { SQL, Column } from "drizzle-orm";
import { decodeCursor, buildCursorPage, type CursorPage } from "../core/pagination.js";
import { type KeysetColumnSpec, buildKeysetCursor } from "../sql/cursor.js";
import { whereAll } from "../sql/expressions.js";
export interface WindowOptions {
  orderBy: readonly KeysetColumnSpec[];
  before?: string | null | undefined;
  after?: string | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | undefined;
  where?: SQL | undefined;
  tieBreaker?: "id";
  strict?: boolean | undefined;
}
function validateDirection(options: WindowOptions) {
  if (
    [options.before, options.after, options.cursor].filter((x) => x !== null && x !== undefined)
      .length > 1
  )
    throw new TypeError("Specify one of before, after or cursor");
}
export function cursorOrder(options: WindowOptions, idColumn: Column, idKey: string) {
  const order = options.orderBy;
  if (options.tieBreaker === "id" && !order.some((o) => o.column === idColumn))
    return [...order, { key: idKey, column: idColumn, direction: "asc" as const }];
  return order;
}
export function windowQuery(options: WindowOptions) {
  validateDirection(options);
  const reverse = options.before !== undefined && options.before !== null;
  const order = reverse
    ? options.orderBy.map((o) => ({
        ...o,
        direction: o.direction === "asc" ? ("desc" as const) : ("asc" as const),
      }))
    : options.orderBy;
  const cursor = options.before ?? options.after ?? options.cursor;
  const values = decodeCursor(cursor);
  if (
    (options.strict || options.before !== undefined || options.after !== undefined) &&
    cursor !== undefined &&
    cursor !== null &&
    (!values ||
      order.some(
        ({ key }) =>
          !Object.hasOwn(values, key) || (typeof values[key] === "object" && values[key] !== null),
      ))
  )
    throw new TypeError("Invalid cursor");
  const keyset = buildKeysetCursor(order, values);
  return { where: whereAll(options.where, keyset.where), orderBy: keyset.orderBy };
}

export function windowPage<T>(
  rows: readonly T[],
  limit: number,
  options: WindowOptions,
  encode: (item: T) => string,
): CursorPage<T> {
  const page = buildCursorPage(rows, limit, encode);
  if (options.before === undefined && options.after === undefined) return page;
  const reverse = options.before !== undefined && options.before !== null;
  const first = page.items[0];
  const opposite = (options.before ?? options.after) && first !== undefined ? encode(first) : null;
  return reverse
    ? {
        items: page.items.map((_, i, items) => items[items.length - 1 - i]!),
        prevCursor: page.nextCursor,
        nextCursor: opposite,
        hasMore: page.hasMore,
      }
    : { ...page, prevCursor: opposite };
}
