import { PGlite } from "@electric-sql/pglite";
import { registerHooks } from "node:module";
import { randomUUID } from "node:crypto";
import { repairSchema, repairTables } from "../lib/finish-repair.js";

// Use the app's real DDL collector with a private, in-memory Neon adapter.
// Never accept a database URL, data directory, SQL or DDL from a backup.
export async function isolatedRepairCopy(backup) {
  const db = new PGlite();
  function query(text, params = []) {
    const run = async client => (await client.query(text, params)).rows;
    run.then = (ok, fail) => run(db).then(ok, fail);
    return run;
  }
  const sql = (parts,...params) => query(parts.reduce((s,part,i) => s + "$" + i + part), params);
  sql.query = query;
  sql.isolatedRepairCopy = true;
  sql.transaction = statements => db.transaction(async tx => {
    const results = [];
    for (const step of statements) results.push(await step(tx));
    return results;
  });
  const key = "repair-" + randomUUID();
  const schema = new URL("../lib/db.js?" + key, import.meta.url).href;
  const hooks = registerHooks({resolve(specifier, context, next) {
    if (context.parentURL === schema && specifier === "@neondatabase/serverless") {
      return {shortCircuit:true, url:"data:text/javascript," + encodeURIComponent(
        "export const neon=()=>globalThis[" + JSON.stringify(key) + "]")};
    }
    if (specifier.startsWith("@/lib/")) return {shortCircuit:true,
      url:new URL("../" + specifier.slice(2),import.meta.url).href};
    return next(specifier,context);
  }});
  try {
    const ddl = await import(schema);
    const previous = process.env.DATABASE_URL;
    let initialized;
    globalThis[key] = sql;
    try {
      process.env.DATABASE_URL = "in-memory-only";
      if (ddl.getSql() !== sql) throw new Error("Not an isolated copy");
      initialized = ddl.ensureSchema();
    } finally {
      delete globalThis[key];
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
    await initialized;
    await repairSchema(sql);
    if (backup) {
      const inserts = Object.keys(repairTables).map(table => sql.query(
        `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`,
        [JSON.stringify(backup.tables[table])]));
      // Restore capture facts and deliveries verbatim. The live ingestion
      // trigger must not synthesize replacement cases while loading the copy.
      await sql.transaction([sql`ALTER TABLE finish_events DISABLE TRIGGER USER`,
        ...inserts, sql`ALTER TABLE finish_events ENABLE TRIGGER USER`]);
    }
    return {sql, close:() => db.close()};
  } catch (error) {
    await db.close();
    throw error;
  } finally {
    hooks.deregister();
  }
}
