import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScenarioBundle } from "../src/scenario/bundle.js";
import { engineRegistry } from "../src/scenario/index.js";
import { REPO_ROOT } from "./repo.js";

/** The engine's list: every command, event and reducer it registers, committed once. */
export const ENGINE_LIST_FILE = join(REPO_ROOT, "packages/simulator/engine-list.txt");

/** The list as its file holds it: one sorted `<kind> <name> <version>` line per entry. */
export function engineListText(kernel: ScenarioBundle["kernel"] = engineRegistry()): string {
  const lines = (kind: string, entries: ScenarioBundle["kernel"]["commands"]) =>
    entries.map(({ type, version }) => `${kind} ${type} ${version}\n`);
  return [
    ...lines("command", kernel.commands),
    ...lines("event", kernel.events),
    ...lines("reducer", kernel.reducers),
  ]
    .sort()
    .join("");
}

/** The versions of each `<kind> <name>` of a list file's text. */
function versions(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of text.split("\n").filter(Boolean)) {
    const at = line.lastIndexOf(" ");
    const entry = line.slice(0, at);
    const earlier = found.get(entry);
    found.set(entry, `${earlier === undefined ? "" : `${earlier}, `}${line.slice(at + 1)}`);
  }
  return found;
}

/** Each entry added to, removed from or re-versioned in the `committed` list to give `actual`. */
export function engineListChanges(committed: string, actual: string): string[] {
  if (committed === actual) return [];
  const before = versions(committed);
  const after = versions(actual);
  const changes = [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((entry) => {
    const from = before.get(entry);
    const to = after.get(entry);
    if (from === to) return [];
    if (from === undefined) return [`added ${entry} ${to}`];
    if (to === undefined) return [`removed ${entry} ${from}`];
    return [`${entry} changed version from ${from} to ${to}`];
  });
  return changes.length > 0 ? changes : ["the entries are the same, but not one sorted line each"];
}

/** Writes the engine's list when it differs from the committed one, and returns what changed. */
export function writeEngineList(): string[] {
  let committed = "";
  try {
    committed = readFileSync(ENGINE_LIST_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const actual = engineListText();
  const changes = engineListChanges(committed, actual);
  if (changes.length > 0) writeFileSync(ENGINE_LIST_FILE, actual);
  return changes;
}
