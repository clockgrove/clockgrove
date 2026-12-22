import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { openWorld, WorldStartError } from "./playtest.mjs";

/**
 * @typedef {{place: string|null, carried: string[], score: number|null}} State
 * @typedef {{action: Record<string, any>, outcome: string, ruled?: true, state: State}} Step
 * @typedef {{index: number, kind: string, difference: string}} Failure
 */

const SAVE_USAGE =
  "Usage: clockgrove world playtest save --pack <directory> --record <file> [--name <name>]";
const REPLAY_USAGE =
  "Usage: clockgrove world playtest replay --pack <directory> [--live --repeats N [--spend-cap DOLLARS] [--referee-script FILE]]";
// Action fields that carry an object or character id, which differ from game to game.
const OPERANDS = ["objectId", "containerId", "toolId", "targetId", "characterId", "target"];

/** @param {string} pack */
const goldens = (pack) => join(pack, "playtest-goldens");

/** @param {any} answer @returns {any} the played answer, when `answer` is one */
function played(answer) {
  const value = answer?.answer ?? answer;
  return value && typeof value === "object" && typeof value.outcome === "string" ? value : null;
}

/** @param {any} answer @returns {{outcome: string, state: State}} */
function observe(answer) {
  const carried = Array.isArray(answer.inventory) ? answer.inventory : [];
  return {
    outcome: answer.refusal?.code ?? answer.outcome,
    state: {
      place: typeof answer.look?.name === "string" ? answer.look.name : null,
      carried: carried
        .map((/** @type {any} */ thing) => thing?.name)
        .filter((/** @type {unknown} */ name) => typeof name === "string")
        .sort(),
      score: Number.isFinite(answer.score) ? answer.score : null,
    },
  };
}

/** @param {unknown} value @param {Map<string, string>} names */
function learn(value, names) {
  if (Array.isArray(value)) for (const entry of value) learn(entry, names);
  else if (value && typeof value === "object") {
    const { id, name } = /** @type {any} */ (value);
    if (typeof id === "string" && typeof name === "string") names.set(id, name);
    for (const entry of Object.values(value)) learn(entry, names);
  }
}

/** @param {any} record @returns {Step[]} */
export function goldenSteps(record) {
  const names = new Map();
  /** @type {Step[]} */
  const steps = [];
  for (const call of Array.isArray(record.calls) ? record.calls : []) {
    const answer = played(call?.answer);
    if (call?.name === "act" && answer && call.input?.action) {
      /** @type {Record<string, any>} */
      const action = { ...call.input.action };
      for (const key of OPERANDS) {
        if (names.has(action[key])) action[key] = { name: names.get(action[key]) };
      }
      const { outcome, state } = observe(answer);
      steps.push({
        action,
        outcome,
        ...(answer.ruling && typeof answer.ruling === "object" && { ruled: true }),
        state,
      });
    }
    learn(call?.answer, names);
  }
  return steps;
}

/** @param {string[]} args */
export async function saveGolden(args) {
  /** @type {{pack?: string, record?: string, name?: string}} */
  let values = {};
  try {
    ({ values } = parseArgs({
      args,
      options: { pack: { type: "string" }, record: { type: "string" }, name: { type: "string" } },
    }));
  } catch {}
  const { pack, record: file } = values;
  const name = values.name ?? (file && basename(file, ".json"));
  if (!pack || !file || !name || !/^[A-Za-z0-9._-]+$/.test(name)) {
    console.error(SAVE_USAGE);
    return 2;
  }
  let record;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    console.error(`Could not read the playtest record ${file}.`);
    return 1;
  }
  if (record?.won !== true) {
    console.error(`${file} is not a won playtest; only a win can be saved as a golden.`);
    return 1;
  }
  const golden = {
    pack: { id: record.pack?.id, version: record.pack?.version },
    steps: goldenSteps(record),
  };
  const path = join(goldens(pack), `${name}.json`);
  try {
    await mkdir(goldens(pack), { recursive: true });
    await writeFile(path, `${JSON.stringify(golden, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    console.error(
      error?.code === "EEXIST"
        ? `A playtest golden already exists at ${path}; choose another --name.`
        : `Could not save ${path}.`,
    );
    return 1;
  }
  console.log(`Saved ${path}`);
  return 0;
}

/** @param {unknown} value */
const show = (value) => (Array.isArray(value) ? `[${value.join(", ")}]` : String(value));

/** @param {{outcome: string, state: State}} expected @param {{outcome: string, state: State}} got */
function difference(expected, got) {
  if (expected.outcome !== got.outcome)
    return `outcome expected ${expected.outcome}, got ${got.outcome}`;
  for (const key of /** @type {const} */ (["place", "carried", "score"])) {
    const [want, have] = [expected.state[key], got.state[key]];
    if (JSON.stringify(want) !== JSON.stringify(have))
      return `${key} expected ${show(want)}, got ${show(have)}`;
  }
  return undefined;
}

/**
 * Calls one guest tool and reads its first text content as JSON.
 * @param {Client} client @param {string} name @param {Record<string, unknown>} input
 * @returns {Promise<{value?: any, error?: string}>}
 */
async function tool(client, name, input) {
  try {
    const result = await client.callTool({ name, arguments: input });
    const first = /** @type {any} */ (result.content)?.[0];
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) return { error: text || `${name} failed` };
    return { value: JSON.parse(text) };
  } catch (error) {
    return { error: `${name} failed: ${error?.message ?? error}` };
  }
}

/** @param {Record<string, any>} action @param {any} look */
function resolve(action, look) {
  const entries = [look?.things, look?.answer?.inventory, look?.people].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
  const resolved = { ...action };
  for (const key of OPERANDS) {
    const name = action[key]?.name;
    if (typeof name !== "string") continue;
    const found = entries.find((entry) => entry?.name === name && typeof entry.id === "string");
    if (!found) return { missing: name };
    resolved[key] = found.id;
  }
  return { action: resolved };
}

/**
 * Plays `steps` in a fresh game and stops at the first difference.
 * @param {Client} client @param {Step[]} steps
 * @returns {Promise<{failure?: Failure, matched: boolean[]}>}
 */
async function play(client, steps) {
  /** @type {boolean[]} */
  const matched = [];
  const fail = (/** @type {number} */ index, /** @type {string} */ text) => ({
    failure: {
      index: index + 1,
      kind: String(steps[index]?.action.kind ?? "start_game"),
      difference: text,
    },
    matched,
  });
  const start = await tool(client, "start_game", {});
  const { gameId, token } = start.value ?? {};
  if (typeof gameId !== "string" || typeof token !== "string") {
    return fail(0, start.error ?? "start_game gave no game");
  }
  for (const [index, step] of steps.entries()) {
    const look = await tool(client, "look", { gameId, token });
    if (look.error) return fail(index, look.error);
    const { action, missing } = resolve(step.action, look.value);
    if (!action) return fail(index, `no "${missing}" to act on`);
    const acted = await tool(client, "act", { gameId, token, action });
    if (acted.error) return fail(index, acted.error);
    const answer = played(acted.value);
    if (!answer) return fail(index, `act gave no answer: ${JSON.stringify(acted.value)}`);
    const found = difference(step, observe(answer));
    if (found) return fail(index, found);
    matched[index] = true;
  }
  return { matched };
}

/** @param {Failure} failure */
const at = ({ index, kind, difference }) => `failed at step ${index} (${kind}): ${difference}`;

/** @param {string[]} args */
export async function replayGoldens(args) {
  /** @type {{pack?: string, live?: boolean, repeats?: string, "spend-cap"?: string, "referee-script"?: string}} */
  let values = {};
  let valid = false;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        pack: { type: "string" },
        live: { type: "boolean" },
        repeats: { type: "string" },
        "spend-cap": { type: "string" },
        "referee-script": { type: "string" },
      },
    }));
    const { live, repeats } = values;
    valid =
      !!values.pack &&
      (live
        ? /^[1-9]\d*$/.test(repeats ?? "") && Number.isSafeInteger(Number(repeats))
        : repeats === undefined && !values["spend-cap"] && !values["referee-script"]);
  } catch {}
  const { pack, live = false } = values;
  if (!valid || !pack) {
    console.error(REPLAY_USAGE);
    return 2;
  }
  const repeats = live ? Number(values.repeats) : 1;
  /** @type {{name: string, steps: Step[], live: boolean}[]} */
  const all = [];
  try {
    const files = (await readdir(goldens(pack))).filter((file) => file.endsWith(".json")).sort();
    for (const file of files) {
      const { steps } = JSON.parse(await readFile(join(goldens(pack), file), "utf8"));
      const name = file.slice(0, -".json".length);
      all.push({ name, steps, live: steps.some((/** @type {Step} */ step) => step.ruled) });
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.error(`Could not read the playtest goldens in ${goldens(pack)}.`);
      return 1;
    }
  }
  if (all.length === 0) {
    console.error(`No playtest goldens in ${goldens(pack)}.`);
    return 1;
  }
  for (const golden of all.filter((golden) => golden.live && !live)) {
    console.log(`Skipped live golden ${golden.name} (replay with --live --repeats N)`);
  }
  const chosen = all.filter((golden) => live || !golden.live);
  if (chosen.length === 0) return 0;
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, stop);
  /** @type {{ready: any, close: () => Promise<void>} | undefined} */
  let world;
  try {
    world = await openWorld(pack, interrupt.signal, {
      args: [
        ...(values["spend-cap"] ? ["--spend-cap", values["spend-cap"]] : []),
        ...(values["referee-script"] ? ["--referee-script", values["referee-script"]] : []),
      ],
      // Live replays let the engine rule with the author's own gateway key.
      env: live ? { VERCEL_AI_GATEWAY_API_KEY: process.env.VERCEL_AI_GATEWAY_API_KEY } : {},
    });
    const client = new Client({ name: "clockgrove-playtest-replay", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(world.ready.mcpUrl)));
    let passed = true;
    for (const { name, steps, live: ruled } of chosen) {
      if (interrupt.signal.aborted) break;
      const results = [];
      for (let repeat = 0; repeat < (ruled ? repeats : 1); repeat++)
        results.push(await play(client, steps));
      const failed = results.find((result) => result.failure);
      if (failed) passed = false;
      if (!ruled) {
        console.log(
          `${name}: ${failed?.failure ? at(failed.failure) : `passed, ${steps.length} steps`}`,
        );
        continue;
      }
      const count = results.filter((result) => !result.failure).length;
      console.log(
        `${name}: ${failed ? "failed" : "passed"}, ${count} of ${repeats} repeats matched`,
      );
      for (const [index, step] of steps.entries()) {
        if (!step.ruled) continue;
        const hits = results.filter((result) => result.matched[index]).length;
        console.log(`  step ${index + 1} (${step.action.kind}): ${hits} of ${repeats} matched`);
      }
      if (failed?.failure)
        console.log(`  repeat ${results.indexOf(failed) + 1} ${at(failed.failure)}`);
    }
    await client.close();
    return passed && !interrupt.signal.aborted ? 0 : 1;
  } catch (error) {
    console.error(
      error instanceof WorldStartError
        ? "The world did not start."
        : "The replay stopped unexpectedly.",
    );
    return 1;
  } finally {
    for (const signal of signals) process.off(signal, stop);
    await world?.close();
  }
}
