import { applyMigrations, discoverPostgresTools } from "./lib.mjs";

// Creates the schema from the baseline in db/schema/ on an empty database. Before 1.0 a deployed
// database is recreated from the baseline: one that already holds the schema is refused.
const tools = await discoverPostgresTools();
await applyMigrations(tools, process.env);
console.log("the database schema is created from the db/schema baseline");
