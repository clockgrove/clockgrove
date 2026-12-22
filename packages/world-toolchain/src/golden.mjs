import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { openWorld, WorldStartError } from "./playtest.mjs";

/**
 * @typedef {{place: string|null, carried: string[], score: number|null}} State
 * @typedef {{action: Record<string, any>, outcome: string, ruled?: true, state: State}} Step
 * @typedef {{index: number, kind: string, difference: string}} Failure
 * @typedef {{name: string, description?: string, carried?: true, person?: true}} Reference
 */

const SAVE_USAGE =
  "Usage: clockgrove world playtest save --pack <directory> --record <file> [--name <name>] [--wording STEP=TEXT ...]";
const REPLAY_USAGE =
  "Usage: clockgrove world playtest replay --pack <directory> [--live --repeats N [--spend-cap DOLLARS] [--referee-script FILE]]";
// Action fields that carry an object or character id, which differ from game to game.
const OPERANDS = ["objectId", "containerId", "toolId", "targetId", "characterId", "target"];
// The agent's own words in an action, which a golden never keeps; the author may give wording.
/** @type {Record<string, string>} */
const WORDS = { attempt: "text", say: "text", talk: "topic" };
// Wording sent on replay for a step the author gave none; `talk` needs no topic.
/** @type {Record<string, string>} */
const PLACEHOLDER = { attempt: "Try it.", say: "Hello." };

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

/**
 * Merges every `{id, name}` entry in an answer into `known`, the reference a replay can find it
 * by. A later entry for an id updates only what it states: its name, a description, whether it is
 * carried. An answer that lists the inventory settles `carried` for every known id: listed there
 * (or stated carried) means carried, absent means not. Once listed among people, an id stays a person.
 * @param {unknown} value @param {Map<string, Reference>} [known] @returns {Map<string, Reference>}
 */
function learn(value, known = new Map()) {
  /** @type {Set<string>|undefined} */
  let inventory;
  /** @type {Map<string, boolean>} */
  const stated = new Map();
  /** @param {unknown} node @param {string} [parent] */
  const walk = (node, parent) => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, parent);
      return;
    }
    if (!node || typeof node !== "object") return;
    const { id, name, description, carried: held } = /** @type {any} */ (node);
    if (typeof id === "string" && typeof name === "string") {
      const reference = known.get(id) ?? { name };
      reference.name = name;
      if (typeof description === "string") reference.description = description;
      if (parent === "people" || parent === "speakers") reference.person = true;
      known.set(id, reference);
      if (parent === "inventory") inventory?.add(id);
      if (typeof held === "boolean") stated.set(id, held || stated.get(id) === true);
    }
    for (const [key, entry] of Object.entries(node)) {
      if (key === "inventory" && Array.isArray(entry)) inventory ??= new Set();
      walk(entry, key);
    }
  };
  walk(value);
  for (const [id, reference] of known) {
    const carried = inventory
      ? inventory.has(id) || stated.get(id) === true
      : (stated.get(id) ?? reference.carried === true);
    if (carried) reference.carried = true;
    else delete reference.carried;
  }
  return known;
}

/** @param {any} answer @returns {string|undefined} the player's own id in a game answer */
function self(answer) {
  const value = answer?.answer ?? answer;
  const id = value?.guestId ?? value?.look?.selfId;
  return typeof id === "string" ? id : undefined;
}

/** @param {any} call @returns {string|undefined} */
const gameOf = (call) => call?.input?.gameId ?? call?.answer?.gameId;

/**
 * The steps of the game that set the record's result: each `act` with its operands as references
 * and the agent's own words left out. Like the recorder, the result is the last call whose answer
 * is `playing` or `won`; a record whose last such answer did not win has no golden (null).
 * @param {any} record @returns {Step[]|null}
 */
export function goldenSteps(record) {
  const calls = Array.isArray(record.calls) ? record.calls : [];
  const last = calls.findLast((/** @type {any} */ call) =>
    ["playing", "won"].includes(played(call?.answer)?.outcome),
  );
  const game = gameOf(last);
  if (played(last?.answer)?.outcome !== "won" || game === undefined) return null;
  /** @type {Map<string, Reference>} */
  const known = new Map();
  /** @type {string|undefined} */
  let player;
  /** @type {Step[]} */
  const steps = [];
  for (const call of calls) {
    if (gameOf(call) !== game) continue;
    const answer = played(call?.answer);
    if (call?.name === "act" && answer && call.input?.action) {
      /** @type {Record<string, any>} */
      const action = { ...call.input.action };
      if (WORDS[action.kind]) delete action[WORDS[action.kind]];
      for (const key of OPERANDS) {
        if (typeof action[key] !== "string") continue;
        if (action[key] === player) action[key] = { self: true };
        else if (known.has(action[key])) action[key] = { ...known.get(action[key]) };
      }
      const { outcome, state } = observe(answer);
      steps.push({
        action,
        outcome,
        ...(answer.ruling && typeof answer.ruling === "object" && { ruled: true }),
        state,
      });
    }
    learn(call?.answer, known);
    player = self(call?.answer) ?? player;
  }
  return steps;
}

/**
 * Puts the author's wording, `STEP=TEXT`, into the steps whose action had the agent's words.
 * @param {Step[]} steps @param {string[]} wordings @returns {string|undefined} what is wrong
 */
function word(steps, wordings) {
  for (const wording of wordings) {
    const match = /^([1-9]\d*)=([\s\S]+)$/u.exec(wording);
    const step = match && steps[Number(match[1]) - 1];
    const field = step && WORDS[step.action.kind];
    if (!match || !field) return `--wording ${wording} names no attempt, say or talk step.`;
    step.action[field] = match[2];
  }
  const unworded = steps.flatMap((step, index) =>
    step.ruled && WORDS[step.action.kind] && step.action[WORDS[step.action.kind]] === undefined
      ? [index + 1]
      : [],
  );
  if (unworded.length > 0)
    return `Step ${unworded.join(", ")} was ruled by the referee; give its wording with --wording STEP=TEXT.`;
  return undefined;
}

/** @param {string[]} args */
export async function saveGolden(args) {
  /** @type {{pack?: string, record?: string, name?: string, wording?: string[]}} */
  let values = {};
  try {
    ({ values } = parseArgs({
      args,
      options: {
        pack: { type: "string" },
        record: { type: "string" },
        name: { type: "string" },
        wording: { type: "string", multiple: true },
      },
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
  const steps = goldenSteps(record);
  if (!steps) {
    console.error(`${file} did not end in a win; only a win can be saved as a golden.`);
    return 1;
  }
  const wrong = word(steps, values.wording ?? []);
  if (wrong) {
    console.error(wrong);
    return 1;
  }
  const golden = { pack: { id: record.pack?.id, version: record.pack?.version }, steps };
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

/**
 * Finds each referenced operand in a fresh `look`: the player itself, or the one entity with
 * the reference's name, description, carried state and kind. A reference that matches no entity,
 * or more than one, is a problem: a replay never picks one of several.
 * @param {Record<string, any>} action @param {any} look @param {string|undefined} player
 */
export function resolve(action, look, player) {
  const here = [...learn({ things: look?.things, inventory: look?.answer?.inventory })];
  const people = [...learn({ people: look?.people })];
  const resolved = { ...action };
  const field = WORDS[action.kind];
  if (field && resolved[field] === undefined && PLACEHOLDER[action.kind])
    resolved[field] = PLACEHOLDER[action.kind];
  for (const key of OPERANDS) {
    const reference = action[key];
    if (!reference || typeof reference !== "object") continue;
    if (reference.self) {
      if (!player) return { problem: 'no "you" to act on' };
      resolved[key] = player;
      continue;
    }
    const found = (reference.person ? people : here).filter(
      ([, entity]) =>
        entity.name === reference.name &&
        (reference.description === undefined || entity.description === reference.description) &&
        (reference.person || !entity.carried === !reference.carried),
    );
    if (found.length === 0) return { problem: `no "${reference.name}" to act on` };
    if (found.length > 1)
      return {
        problem: `${found.length} things match "${reference.name}"; cannot tell which to act on`,
      };
    resolved[key] = found[0]?.[0];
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
    const { action, problem } = resolve(
      step.action,
      look.value,
      self(look.value) ?? self(start.value),
    );
    if (!action) return fail(index, problem ?? "nothing to act on");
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
  /** @type {string[]} */
  let files = [];
  try {
    files = (await readdir(goldens(pack))).filter((file) => file.endsWith(".json")).sort();
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.error(`Could not read the playtest goldens in ${goldens(pack)}.`);
      return 1;
    }
  }
  for (const file of files) {
    const path = join(goldens(pack), file);
    let steps;
    try {
      ({ steps } = JSON.parse(await readFile(path, "utf8")));
    } catch {}
    if (!Array.isArray(steps)) {
      console.error(`Could not read the playtest golden ${path}.`);
      return 1;
    }
    const name = file.slice(0, -".json".length);
    all.push({ name, steps, live: steps.some((/** @type {Step} */ step) => step.ruled) });
  }
  if (all.length === 0) {
    console.error(`No playtest goldens in ${goldens(pack)}.`);
    return 1;
  }
  for (const golden of all.filter((golden) => golden.live && !live)) {
    console.log(`Skipped live golden ${golden.name} (replay with --live --repeats N)`);
  }
  const ordinary = all.filter((golden) => !golden.live);
  const ruled = live ? all.filter((golden) => golden.live) : [];
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, stop);
  try {
    let passed = true;
    // Ordinary goldens play in a world with the referee off; only live ones get the referee.
    if (ordinary.length > 0)
      passed = (await replayIn(pack, ordinary, 1, [], {}, interrupt)) && passed;
    if (ruled.length > 0 && !interrupt.signal.aborted) {
      const args = [
        ...(values["spend-cap"] ? ["--spend-cap", values["spend-cap"]] : []),
        ...(values["referee-script"] ? ["--referee-script", values["referee-script"]] : []),
      ];
      // Live replays let the engine rule with the author's own gateway key.
      const env = { VERCEL_AI_GATEWAY_API_KEY: process.env.VERCEL_AI_GATEWAY_API_KEY };
      passed = (await replayIn(pack, ruled, repeats, args, env, interrupt)) && passed;
    }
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
  }
}

/**
 * Starts one local world and plays `chosen` in it, a live golden `repeats` times.
 * @param {string} pack @param {{name: string, steps: Step[], live: boolean}[]} chosen
 * @param {number} repeats @param {string[]} args @param {NodeJS.ProcessEnv} env
 * @param {AbortController} interrupt @returns {Promise<boolean>} whether every golden passed
 */
async function replayIn(pack, chosen, repeats, args, env, interrupt) {
  const world = await openWorld(pack, interrupt.signal, { args, env });
  try {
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
    return passed;
  } finally {
    await world.close();
  }
}
