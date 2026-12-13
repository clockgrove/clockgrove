import assertStrict from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { psqlQuery } from "./lib.mjs";

const attackSuitePath = new URL("../../tests/database/authorization.sql", import.meta.url);

export async function runAttackSuite(tools, environment) {
  const [runtimeAttacks, readerAttacks] = (await readFile(attackSuitePath, "utf8")).split(
    "\n-- Ecology authenticator reader (separate login).\n",
  );
  assertStrict.ok(readerAttacks, "ecology reader authorization checks are missing");
  const runtime = await psqlQuery(
    tools,
    { ...environment, PGUSER: "clockgrove_runtime" },
    runtimeAttacks,
    { viaStdin: true },
  );
  const reader = await psqlQuery(
    tools,
    { ...environment, PGUSER: "clockgrove_world_reader" },
    readerAttacks,
    { viaStdin: true },
  );
  return runtime + reader;
}
