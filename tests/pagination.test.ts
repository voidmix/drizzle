import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSingleRow,
  buildCursorPage,
  buildOffsetPage,
  clampLimit,
  decodeCursor,
  encodeCursor,
  firstOrNull,
} from "../src/index.js";

test("cursor and offset pagination helpers handle limits, encoding, and boundaries", () => {
  assert.equal(clampLimit(undefined), 25);
  assert.equal(clampLimit(-5), 1);
  assert.equal(clampLimit(999, { maxLimit: 50 }), 50);

  const cursor = encodeCursor({ id: "row_10", seq: 10 });
  assert.deepEqual(decodeCursor(cursor), { id: "row_10", seq: 10 });
  assert.equal(decodeCursor("not-valid-json!!!"), null);
  assert.equal(decodeCursor(null), null);

  const rows = [
    { id: "a", seq: 1 },
    { id: "b", seq: 2 },
    { id: "c", seq: 3 },
  ];
  const page1 = buildCursorPage(rows, 2, (r) => encodeCursor({ id: r.id, seq: r.seq }));
  assert.equal(page1.items.length, 2);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(decodeCursor(page1.nextCursor), { id: "b", seq: 2 });

  const lastPage = buildCursorPage(rows.slice(0, 2), 2, (r) => encodeCursor({ id: r.id }));
  assert.equal(lastPage.hasMore, false);
  assert.equal(lastPage.nextCursor, null);

  const offset = buildOffsetPage(["x", "y"], { page: 2, pageSize: 2, total: 5 });
  assert.equal(offset.totalPages, 3);
  assert.equal(offset.hasPrev, true);
  assert.equal(offset.hasNext, true);

  assert.equal(firstOrNull([]), null);
  assert.equal(firstOrNull([42]), 42);
  assert.equal(assertSingleRow(["only"]), "only");
  assert.throws(() => assertSingleRow([]), /Expected exactly one row/);
});
