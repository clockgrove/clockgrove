import type { CommandTable } from "../args.js";
import { checkCaveWinnability } from "../winnability.js";
import { BRIEF_COMMANDS } from "./brief.js";
import { capabilities } from "./capabilities.js";
import { PACK_COMMANDS } from "./pack.js";
import { SCENARIO_COMMANDS } from "./scenario.js";
import { SIMULATE_COMMANDS } from "./simulate.js";

/** Every command, by `<group> <command>`. */
export const COMMANDS: CommandTable = new Map([
  ["capabilities --json", capabilities],
  ["cave winnability", { options: [], run: async () => checkCaveWinnability() }],
  ...BRIEF_COMMANDS,
  ...PACK_COMMANDS,
  ...SIMULATE_COMMANDS,
  ...SCENARIO_COMMANDS,
]);
