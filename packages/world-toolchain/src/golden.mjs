import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { sharedCalls } from "./group-playtest.mjs";
import { bind, livingSteps, remember, visitorOf } from "./living-record.mjs";
import { openWorld, WorldStartError } from "./playtest.mjs";

/**
 * @typedef {{place: string|null, carried: string[], score: number|null}} State
 * @typedef {{action: Record<string, any>, outcome: string, ruled?: true, town?: boolean, state: State}} Step
 * @typedef {{index: number, kind: string, difference: string}} Failure
 * @typedef {{name: string, description?: string, carried?: true, person?: true}} Reference
 */

const SAVE_USAGE =
  "Usage: clockgrove world playtest save --pack <directory> --record <file> [--name <name>] [--wording STEP[.FIELD]=TEXT ...]";
const REPLAY_USAGE =
  "Usage: clockgrove world playtest replay --pack <directory> [--live --repeats N [--spend-cap DOLLARS] [--referee-script FILE]]";
// Action fields that carry an object or character id, which differ from game to game.
const OPERANDS = ["objectId", "containerId", "toolId", "targetId", "characterId", "target"];
// The agent's own words in an action, which a golden never keeps; the author may give wording.
/** @type {Record<string, string>} */
const WORDS = {
  words: "text",
  attempt: "text",
  say: "text",
  talk: "topic",
  emote: "text",
  whisper: "text",
  write: "text",
  order: "words",
};
// Wording sent on replay for a step the author gave none; `talk` needs no topic.
/** @type {Record<string, string>} */
const PLACEHOLDER = {
  words: "Try it.",

  attempt: "Try it.",
  say: "Hello.",
  talk: "Hello.",
  emote: "Waves.",
  whisper: "Hello.",
  write: "Hello.",
};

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
 * by. A later entry for an id updates only what it states: its name, a description. Only an
 * answer's inventory list says what is carried: when an answer has one, every known id listed
 * there is carried and every other is not; an entry's own `carried` flag is never read, and an
 * answer with no inventory leaves `carried` as it was. Once listed among people, an id stays a person.
 * @param {unknown} value @param {Map<string, Reference>} [known] @returns {Map<string, Reference>}
 */
function learn(value, known = new Map()) {
  /** @type {Set<string>|undefined} */
  let inventory;
  /** @param {unknown} node @param {string} [parent] */
  const walk = (node, parent) => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, parent);
      return;
    }
    if (!node || typeof node !== "object") return;
    const { id, name, description } = /** @type {any} */ (node);
    if (typeof id === "string" && typeof name === "string") {
      const reference = known.get(id) ?? { name };
      reference.name = name;
      if (typeof description === "string") reference.description = description;
      if (parent === "people" || parent === "speakers") reference.person = true;
      known.set(id, reference);
      if (parent === "inventory") inventory?.add(id);
    }
    for (const [key, entry] of Object.entries(node)) {
      if (key === "inventory" && Array.isArray(entry)) inventory ??= new Set();
      walk(entry, key);
    }
  };
  walk(value);
  if (!inventory) return known;
  for (const [id, reference] of known) {
    if (inventory.has(id)) reference.carried = true;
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
 * @param {any} record @param {Map<string,string>} [wording] @returns {Step[]|null}
 */
export function goldenSteps(record, wording) {
  const calls = Array.isArray(record.calls) ? record.calls : [];
  if (
    calls.some(
      (/** @type {any} */ call) => call?.name === "play_start" || call?.name === "play_join",
    )
  )
    return livingSteps(calls, livingLook, observe, wording);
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

/** @param {Step} step */
function fieldOf(step) {
  if ("player" in step) {
    if (step.action.kind === "talk") return "text";
    if (step.action.kind === "order" && !("wording" in step)) return undefined;
  }
  return WORDS[step.action.kind];
}

/**
 * Puts the author's wording, `STEP=TEXT`, into the steps whose action had the agent's words.
 * @param {Step[]} steps @param {string[]} wordings @returns {string|undefined} what is wrong
 */
function word(steps, wordings) {
  for (const wording of wordings) {
    const match = /^([1-9]\d*)=([\s\S]+)$/u.exec(wording);
    const step = match && steps[Number(match[1]) - 1];
    const field = step && fieldOf(step);
    if (!match || !field) return `--wording ${wording} does not name a step with wording.`;
    step.action[field] = match[2];
  }
  const unworded = steps.flatMap((step, index) => {
    const field = fieldOf(step);
    return step.ruled && field && step.action[field] === undefined ? [index + 1] : [];
  });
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
    if (record?.mode === "shared" && record.won === true)
      record.calls = await sharedCalls(dirname(file), record);
  } catch {
    console.error(`Could not read the playtest record ${file}.`);
    return 1;
  }
  if (record?.won !== true) {
    console.error(`${file} is not a won playtest; only a win can be saved as a golden.`);
    return 1;
  }
  // Apply labels during projection so subsequent exits, references and checks follow them.
  const labels = new Map();
  const speech = [];
  for (const arg of values.wording ?? []) {
    const match = /^([1-9]\d*)\.(name|description|exit|returnExit)=([\s\S]+)$/u.exec(arg);
    if (match) labels.set(match[1] + "." + match[2], match[3]);
    else speech.push(arg);
  }
  let steps;
  try {
    steps = goldenSteps(record, labels);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (!steps) {
    console.error(`${file} did not end in a win; only a win can be saved as a golden.`);
    return 1;
  }
  const missing = [];
  for (const [index, step] of steps.entries()) {
    if (!("player" in step) || !["build", "describe", "name"].includes(step.action.kind)) continue;
    for (const field of ["name", "description", "exit", "returnExit"]) {
      if (!Object.hasOwn(step.action, field)) continue;
      const key = index + 1 + "." + field;
      if (!labels.delete(key))
        missing.push(
          `Step ${index + 1} (${step.action.kind}) uses substitute wording. Supply --wording ${key}=TEXT to replace it.`,
        );
    }
  }
  if (labels.size) {
    console.error(`--wording ${labels.keys().next().value} does not name a field with wording.`);
    return 1;
  }
  for (const warning of missing) console.warn(warning);
  const wrong = word(steps, speech);
  if (wrong) {
    console.error(wrong);
    return 1;
  }
  for (const [index, step] of steps.entries()) {
    const field = fieldOf(step);
    if ("player" in step && field && !step.action[field])
      console.warn(
        `Step ${index + 1} (${step.action.kind}) uses substitute wording. Supply --wording ${index + 1}=TEXT to replace it.`,
      );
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
    if (result.isError) {
      if (name === "play_act" && text.startsWith("{")) {
        const refusal = JSON.parse(text);
        const code = refusal.code ?? refusal.error;
        if (code) return { value: { outcome: { status: "refused", code } } };
      }
      return { error: text || `${name} failed` };
    }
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

/** Recorded verbs stay in the golden. Only the guest tool vocabulary changes.
 * @param {Record<string,any>} action
 */
export function livingAction(action) {
  switch (action.kind) {
    case "attempt":
      // play_act accepts tool and target constraints only alongside words.
      return action.toolId || action.targetId ? { ...action, kind: "words" } : action;
    case "move":
      return { ...action, kind: "go" };
    case "pickup":
    case "drop":
    case "deposit":
      return {
        kind: "carry",
        act: action.kind === "pickup" ? "pickup" : "drop",
        thingId: action.objectId,
      };
    default:
      return action;
  }
}

/** A living look names carried things by ID. Keep the descriptions from when they were visible.
 * @param {any} look @param {Map<string,Reference>} known
 */
function livingLook(look, known) {
  learn(look.things, known);
  const inventory = (look.inventory ?? []).map((/** @type {string} */ id) => ({
    id,
    ...known.get(id),
  }));
  const here = {
    things: [...(look.things ?? []), ...(look.made ?? [])],
    people: [...(look.people ?? []), ...(look.residents ?? [])],
    answer: { inventory },
  };
  learn(here, known);
  return { ...here, ids: new Set(learn(here).keys()) };
}

/** Handwritten guest routes may leave the selected game's instance implicit.
 * @param {string} kind */
function gameOperand(kind) {
  return (
    (kind.startsWith("game-") && kind !== "game-start") ||
    ["try", "lay", "draw-card"].includes(kind)
  );
}

/** @typedef {{players:number,game:string,start:boolean}} Route */

/** Play in a fresh world, joining visitors when they first entered the recording.
 * @param {Client} client @param {any[]} steps @param {Route} [route]
 * @param {(result:any)=>Promise<void>} [capture]
 */
export async function play(client, steps, route, capture) {
  /** @type {boolean[]} */
  const matched = [];
  const fail = (/** @type {number} */ index, /** @type {string} */ difference) => ({
    failure: {
      index: index + 1,
      kind: String(steps[index]?.action.kind ?? "play_start"),
      difference,
    },
    matched,
  });
  const count = Math.max(
    route?.players ?? 1,
    ...steps.map((step) => step.afterJoin ?? step.seated ?? 1),
  );
  /** @type {ReturnType<typeof visitorOf>[]} */
  const visitors = [];
  /** @type {string|undefined} */
  let invitation;
  let ending;
  /** @param {number} seats */
  async function seat(seats) {
    while (visitors.length < seats) {
      const joined =
        steps[0]?.town === true
          ? await tool(client, "play_join", {})
          : visitors.length
            ? await tool(client, "play_join", { invitation })
            : await tool(client, "play_start", {
                entry: count === 1 ? "one" : "invited",
                time: "play",
              });
      if (!joined.value?.token) return joined.error ?? "could not join";
      invitation ??= joined.value.invitation;
      const visitor = visitorOf(joined.value);
      visitors.push(visitor);
      await capture?.(joined.value);
      if (joined.value.look) livingLook(joined.value.look, visitor.known);
    }
    return undefined;
  }
  for (const [index, step] of steps.entries()) {
    if (route && ending) return fail(index, "game already ended");
    const problem = await seat(step.seated ?? count);
    if (problem) return fail(index, problem);
    if (index === 0 && route?.start && !steps.some((s) => s.action.kind === "game-start")) {
      const host = visitors[0];
      const start = await tool(client, "play_act", {
        token: host.token,
        action: { kind: "game-start", game: route.game },
      });
      if (start.error || start.value.outcome.code)
        return fail(index, start.error ?? start.value.outcome.code);
      const read = await tool(client, "play_games", { token: host.token });
      const gameId = read.value?.playing.find(
        (/** @type {any} */ g) => g.game.id === route.game,
      )?.id;
      if (!gameId) return fail(index, "game did not open");
      for (const guest of visitors.slice(1)) {
        const invite = await tool(client, "play_act", {
          token: host.token,
          action: { kind: "game-invite", gameId, personaId: guest.id },
        });
        if (invite.error || invite.value.outcome.code)
          return fail(index, invite.error ?? invite.value.outcome.code);
        const join = await tool(client, "play_act", {
          token: guest.token,
          action: { kind: "game-join", gameId },
        });
        if (join.error || join.value.outcome.code)
          return fail(index, join.error ?? join.value.outcome.code);
      }
    }
    const visitor = visitors[(step.player ?? 1) - 1];
    if (!visitor) return fail(index, `expected player ${step.player}, got no player`);
    const { token, known } = visitor;
    const returning = step.action.kind === "play_join";
    let acted;
    if (returning) {
      // A visitor who left has no place to inspect until they re-enter.
      acted = await tool(client, "play_join", { token });
    } else {
      // A temporary departure preserves the last perception, but prevents a new look.
      if (!visitor.away) {
        const inspect = () =>
          tool(client, "play_look", {
            token,
            ...(step.roster && { roster: true }),
            ...(step.action.tradeId && { plot: {} }),
          });
        let look = await inspect();
        // Passage is a queued delivery. Use local/scenario.ts's polling cadence and step deadline.
        if (visitor.crossing) {
          const deadline = Date.now() + 30000;
          while (!look.value?.look?.place && Date.now() < deadline) {
            await delay(250);
            look = await inspect();
          }
          if (!look.value?.look?.place) return fail(index, "did not arrive in the next place");
          visitor.crossing = false;
        }
        if (look.error) return fail(index, look.error);
        await capture?.(look.value);
        remember(visitor, look.value, 0);
      }
      const here = livingLook(visitor.look, known);
      let action;
      if (step.player) {
        /** @type {any[]} */
        let games = [];
        const instance =
          step.action.gameId ??
          (route && !step.state && gameOperand(step.action.kind)
            ? { game: route.game }
            : undefined);
        if (instance && !instance.offered) {
          const read = await tool(client, "play_games", { token });
          if (read.error) return fail(index, read.error);
          remember(visitor, read.value, 0);
          games = [...read.value.playing, ...read.value.invitations];
        }
        try {
          action = bind(
            instance ? { ...step.action, gameId: instance } : step.action,
            visitor,
            visitors,
            games,
            learn(here),
          );
        } catch (error) {
          return fail(index, error.message);
        }
        if (action.kind === "order" && step.wording) action.words ??= "Hello.";
        else if (PLACEHOLDER[action.kind]) action.text ??= PLACEHOLDER[action.kind];
        if (action.kind === "game-hint") {
          const fresh = await tool(client, "play_hint", {
            token,
            gameId: action.gameId,
            level: action.quote?.level ?? action.level,
          });
          const purchase = fresh.value?.hint?.action;
          if (purchase?.kind !== "game-hint" || purchase.gameId !== action.gameId)
            return fail(index, fresh.error ?? "missing hint quote");
          action = purchase;
        }
      } else {
        const resolved = resolve(step.action, here, visitor.id);
        if (!resolved.action) return fail(index, resolved.problem ?? "nothing to act on");
        action = resolved.action;
      }
      const act = livingAction(action);
      const { kind, ...args } = act;
      acted =
        kind === "play_undo" || kind === "play_leave"
          ? await tool(client, kind, { ...args, token })
          : await tool(
              client,
              "play_act",
              kind === "retry"
                ? { token, retry: act.retry }
                : kind === "words"
                  ? { token, words: act.text, toolId: act.toolId, targetId: act.targetId }
                  : { token, action: act },
            );
    }
    if (acted.error)
      return fail(index, `outcome expected ${step.outcome ?? "receipt"}, got ${acted.error}`);
    await capture?.(acted.value);
    const { outcome, look: after } = acted.value ?? {};
    if (returning && !acted.value?.token)
      return fail(index, "expected a rejoined player, got no token");
    if (!returning && !outcome)
      return fail(index, `outcome expected ${step.outcome ?? "receipt"}, got no outcome`);
    if (step.changed !== undefined && outcome?.ruling?.changed !== step.changed)
      return fail(
        index,
        `ruling.changed expected ${step.changed}, got ${outcome?.ruling?.changed ?? "no ruling"}`,
      );
    if (returning || after) visitor.away = false;
    if (step.action.kind === "play_leave" && outcome?.status === "committed") {
      const { peer, stepOut, follow } = step.action;
      if (peer || stepOut || follow) {
        const away = peer?.player ? visitors[peer.player - 1] : visitor;
        away.away = true;
      }
    }
    remember(visitor, acted.value, index + 1);
    visitor.crossing = !!outcome?.crossing;
    const inventory = after && livingLook(after, known).answer.inventory;
    if (step.status && step.status !== outcome?.status)
      return fail(index, `status expected ${step.status}, got ${outcome?.status}`);
    if (route && !step.state && outcome?.code) return fail(index, outcome.code);
    if (step.afterJoin) {
      const problem = await seat(step.afterJoin);
      if (problem) return fail(index, problem);
    }
    let player;
    const snapshot = acted.value.gameScore;
    if (
      !route &&
      step.observer === step.player &&
      step.observer &&
      snapshot &&
      // An ended game's score doesn't tell its ending, so that is read below.
      !snapshot.result &&
      snapshot.game === step.game
    ) {
      player = snapshot;
    } else if (!step.player || step.observer || (route && !step.state)) {
      const observer = step.observer ? visitors[step.observer - 1] : visitor;
      if (!observer) return fail(index, `expected player ${step.observer}, got no observer`);
      const read = await tool(client, "play_games", { token: observer.token });
      if (read.error) return fail(index, read.error);
      remember(observer, read.value, 0);
      const { playing = [], ended = [] } = read.value ?? {};
      const selected = route?.game ?? step.game;
      const games = [...ended, ...playing].filter((g) => !selected || g.game?.id === selected);
      if (!route && (!games.length || (!selected && games.length !== 1)))
        return fail(
          index,
          `expected one matching game${selected ? " " + selected : ""}, got ${games.length}`,
        );
      player = games.at(-1)?.players?.find((/** @type {any} */ p) => p.you);
      if (!player && !route)
        return fail(index, `expected player ${step.observer ?? 1}, got no player result`);
      ending = ended.find((/** @type {any} */ game) => game.game?.id === selected);
    }
    if (step.won && player?.result !== "win")
      return fail(index, `outcome expected won, got ${player?.result ?? "playing"}`);
    if (step.state) {
      const found = difference(
        step,
        observe({
          outcome:
            outcome?.code ?? (player?.result === "win" ? "won" : (player?.result ?? "playing")),
          look: after?.place,
          inventory,
          score: step.player && !step.observer ? null : player?.score,
        }),
      );
      if (found) return fail(index, found);
    }
    matched[index] = true;
  }
  return { matched, failure: undefined, ending };
}

/** @param {string} pack @param {any[]} steps @param {Route} route */
export async function walkthrough(pack, steps, route) {
  const world = await openWorld(pack, new AbortController().signal);
  try {
    const client = new Client({ name: "clockgrove-walkthrough", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(world.ready.mcpUrl)));
    try {
      return await play(client, steps, route);
    } finally {
      await client.close();
    }
  } finally {
    await world.close();
  }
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
  let all;
  try {
    all = await readGoldens(pack);
  } catch (error) {
    console.error(error.message);
    return 1;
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
 * Starts a local world and plays `chosen` in it, a live golden `repeats` times.
 * @param {string} pack @param {{name: string, steps: Step[], live: boolean}[]} chosen
 * @param {number} repeats @param {string[]} args @param {NodeJS.ProcessEnv} env
 * @param {AbortController} interrupt @param {(result:any)=>Promise<void>} [capture] @param {string} [launcher]
 * @returns {Promise<boolean>} whether every golden passed
 */
async function replayIn(pack, chosen, repeats, args, env, interrupt, capture, launcher) {
  /** @type {Awaited<ReturnType<typeof openWorld>> | undefined} */
  let world;
  /** @type {Client | undefined} */
  let client;
  let townUsed = false;
  async function run(/** @type {Step[]} */ steps) {
    // A private play_start already isolates a run. A town survives until its host closes.
    const town = steps[0]?.town === true;
    if (!client || (town && townUsed)) {
      await client?.close();
      await world?.close();
      world = await openWorld(pack, interrupt.signal, { args, env, ...(launcher && { launcher }) });
      client = new Client({ name: "clockgrove-playtest-replay", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(world.ready.mcpUrl)));
      townUsed = false;
    }
    if (town) townUsed = true;
    return play(client, steps, undefined, capture);
  }
  try {
    let passed = true;
    for (const { name, steps, live: ruled } of chosen) {
      if (interrupt.signal.aborted) break;
      const results = [];
      for (let repeat = 0; repeat < (ruled ? repeats : 1); repeat++) results.push(await run(steps));
      const failed = results.find((result) => result.failure);
      if (failed) passed = false;
      if (launcher) continue; // The deploy plan emits a single JSON document.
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
    return passed;
  } finally {
    try {
      await client?.close();
    } finally {
      await world?.close();
    }
  }
}

/** @param {string} pack */
async function readGoldens(pack) {
  /** @type {{name: string, steps: Step[], live: boolean}[]} */
  const all = [];
  /** @type {string[]} */
  let files = [];
  try {
    files = (await readdir(goldens(pack))).filter((file) => file.endsWith(".json")).sort();
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new Error(`Could not read the playtest goldens in ${goldens(pack)}.`);
    }
  }
  for (const file of files) {
    const path = join(goldens(pack), file);
    let steps;
    try {
      ({ steps } = JSON.parse(await readFile(path, "utf8")));
    } catch {}
    if (
      !Array.isArray(steps) ||
      steps.some(
        (step) =>
          !step?.state ||
          typeof step.action?.kind !== "string" ||
          (step.player !== undefined &&
            (!Number.isSafeInteger(step.player) ||
              step.player < 1 ||
              !Number.isSafeInteger(step.seated) ||
              step.seated < step.player ||
              (step.afterJoin !== undefined &&
                (!Number.isSafeInteger(step.afterJoin) || step.afterJoin < step.seated)))),
      )
    ) {
      throw new Error(`Could not read the playtest golden ${path}.`);
    }
    const name = file.slice(0, -".json".length);
    all.push({
      name,
      steps,
      live: steps.some(
        (/** @type {Step} */ step) => step.ruled || step.action.kind === "game-hint",
      ),
    });
  }
  return all;
}

/** @param {string} pack @param {(result:any)=>Promise<void>} capture @param {string} [script] @param {string} [launcher] */
export async function replayLooks(pack, capture, script, launcher) {
  const all = await readGoldens(pack);
  if (!all.length) return;
  const rulings = resolvePath(pack, "playtest-rulings.json");
  if (!script && existsSync(rulings)) script = rulings;
  const args = script ? ["--referee-script", script] : [];
  if (
    !(await replayIn(
      pack,
      all,
      1,
      args,
      { WORLD_MEDIA: "", AI_GATEWAY_API_KEY: "" },
      new AbortController(),
      capture,
      launcher,
    ))
  )
    throw new Error(
      "Playtest golden did not replay. Check the steps and any referee script before painting.",
    );
}
