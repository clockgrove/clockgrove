import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScenarioBundle } from "../src/scenario/bundle.js";
import { engineRegistry } from "../src/scenario/index.js";
import { REPO_ROOT } from "./repo.js";

/**
 * The engine's list: every command, event and reducer it registers, committed once, in a file for
 * each name so that two changes that each add one touch no common file.
 */
export const ENGINE_LIST = join(REPO_ROOT, "packages/simulator/engine-list");

/** The list as its files hold it: one sorted `<kind> <name> <version>` line per entry. */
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

/** The committed list's text; an entry in a file that is not its name's is refused. */
export function committedEngineList(directory = ENGINE_LIST): string {
  return readdirSync(directory)
    .flatMap((file) =>
      readFileSync(join(directory, file), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          if (file !== fileOf(line)) throw new Error(`${file} holds ${line}, not its own name's`);
          return `${line}\n`;
        }),
    )
    .sort()
    .join("");
}

const fileOf = (line: string) => `${line.split(" ")[1]}.txt`;

/** Writes the engine's list when it differs from the committed one, and returns what changed. */
export function writeEngineList(): string[] {
  mkdirSync(ENGINE_LIST, { recursive: true });
  const actual = engineListText();
  const files = new Map<string, string>();
  for (const line of actual.split("\n").filter(Boolean))
    files.set(fileOf(line), `${files.get(fileOf(line)) ?? ""}${line}\n`);
  let committed = "";
  for (const file of readdirSync(ENGINE_LIST)) {
    const text = readFileSync(join(ENGINE_LIST, file), "utf8");
    committed += text;
    if (!files.has(file)) rmSync(join(ENGINE_LIST, file));
    else if (files.get(file) === text) files.delete(file);
  }
  for (const [file, text] of files) writeFileSync(join(ENGINE_LIST, file), text);
  return engineListChanges(
    committed
      .split(/(?<=\n)/u)
      .sort()
      .join(""),
    actual,
  );
}
