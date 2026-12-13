import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
const SAFE_SQL_TYPE_RE =
  /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?(?:\s+[a-zA-Z_][a-zA-Z0-9_]*){0,4}(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])*$/;

const FORBIDDEN_TYPE_KEYWORDS = new Set([
  "select",
  "union",
  "from",
  "where",
  "or",
  "and",
  "drop",
  "alter",
  "insert",
  "update",
  "delete",
  "exec",
  "execute",
  "create",
  "grant",
  "revoke",
  "into",
  "join",
  "having",
  "limit",
  "offset",
  "returning",
  "case",
  "when",
  "then",
  "else",
  "end",
]);

function assertSafeSqlType(typeName: string): string {
  const trimmed = typeName.trim();
  if (!trimmed || !SAFE_SQL_TYPE_RE.test(trimmed)) {
    throw new Error(`Invalid SQL cast type: "${typeName}"`);
  }
  const baseWords = trimmed
    .replace(/\([^)]*\)/g, "")
    .replace(/\[\]/g, "")
    .split(/[\s.]+/)
    .filter(Boolean);
  for (const word of baseWords) {
    if (FORBIDDEN_TYPE_KEYWORDS.has(word.toLowerCase())) {
      throw new Error(`Invalid SQL cast type keyword "${word}" in "${typeName}"`);
    }
  }
  return trimmed;
}

export function buildCastExpr<T = unknown>(expr: SQLWrapper, rawType: string): SQL<T> {
  const safeType = assertSafeSqlType(rawType);
  return sql<T>`CAST(${expr} AS ${sql.raw(safeType)})`;
}
