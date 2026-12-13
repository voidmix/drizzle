import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

test("built subpaths preserve repository inference without type-fest on the consumer side", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const file = path.join(root, "consumer.ts");
  const contracts = readFileSync(path.join(root, "tests/types.ts"), "utf8")
    .replaceAll("../src/pg/query.js", "@voidmix/drizzle/pg/query")
    .replaceAll("../src/sqlite/index.js", "@voidmix/drizzle/sqlite");
  const source =
    contracts +
    `
 import {createQueryDebugger, formatSql, type QueryEvent} from "@voidmix/drizzle/debug";
 import {createSqliteClient} from "@voidmix/drizzle/sqlite/client";
 import {createPgClient} from "@voidmix/drizzle/pg/client";
 const debug = createQueryDebugger({logger(event: QueryEvent) { void event.durationMs; }});
 const sqlite = createSqliteClient({path: ":memory:", debug});
 const pg = createPgClient({url: "postgres://localhost", debug});
 const formatted: string = formatSql("select $1", "postgresql");
 import type {PgClient} from "@voidmix/drizzle/pg/client";
 import {defineFactory} from "@voidmix/drizzle/testing/pg";
 import {definePruner} from "@voidmix/drizzle";
 function useClient(client:PgClient) {
   const users=pgTable("users",{id:integer().primaryKey(),name:text().notNull(),orgId:integer().notNull(),version:integer().notNull().default(1)});
   const people=client.repo(users,{idColumn:users.id,versionColumn:users.version,writable:{insert:["id","orgId","name"],update:["name"]}}).extend(base=>({
    ofOrg:(id:number)=>base.scope(eq(users.orgId,id)),
    named:(name:string)=>base.scope(eq(users.name,name))
   }));
   const view=people.ofOrg(42).named("Alice");
   // @ts-expect-error Scoped methods must preserve the write policy
   view.updateById(1,{orgId:4});
   const usersByOrg:Promise<string[]>=view.pluck(users.name);
   const factory=defineFactory(users,({sequence})=>({id:sequence,orgId:42,name:"Alice"}));
   const row:Promise<typeof users.$inferSelect>=factory.create(people);
   return {row,usersByOrg,cleanup:definePruner(view,{where:()=>eq(users.id,2)})};
 }
 `;
  const options = ts.convertCompilerOptionsFromJson(
    ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config.compilerOptions,
    root,
  ).options;
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.readFile = (p) => (p === file ? source : read(p));
  host.fileExists = (p) =>
    !p.includes("/type-fest/") && !p.includes("/sql-formatter/") && exists(p);
  const program = ts.createProgram([file], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host));
  assert.ok(program.getSourceFiles().some((s) => s.fileName.endsWith("/dist/pg/query.d.ts")));
});
