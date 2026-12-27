/*
 * Whether a player's tool answers meet its goal. reachedIn, notRuled and goalProgress are
 * self-contained: the group playtest also writes their source into the stop hook Claude Code runs
 * after each world call.
 */

/**
 * @typedef {{place:string, ids:string[], name:string|null}|{won:true}} Reach
 * ids: the place's pack id and its private handle (visitor-place-<index>); name: its name.
 */

/**
 * True when value shows the goal reached: a win (`outcome: "won"`, or the guest server's "You
 * have won." block), or the place, as a `place` object with one of its ids, or as a `look` with
 * its name (a private act answer gives the new look without an id). Strings that hold JSON, as a
 * tool result's text blocks do, are read too.
 * @param {Reach} reach
 * @param {unknown} value an answer, a tool result's content blocks or a hook's tool_response
 * @returns {boolean}
 */
export function reachedIn(reach, value) {
  let found = false;
  /** @param {unknown} item @param {string} key */
  const visit = (item, key) => {
    if (found) return;
    if (typeof item === "string") {
      const text = item.trim();
      if ("won" in reach && /^You have won\.$/u.test(text)) found = true;
      else if (text.startsWith("{") || text.startsWith("[")) {
        let parsed;
        try {
          parsed = JSON.parse(text.replace(/\s*You have won\.$/u, ""));
        } catch {
          return;
        }
        visit(parsed, key);
      }
      return;
    }
    if (!item || typeof item !== "object") return;
    const record = /** @type {Record<string, unknown>} */ (item);
    if ("won" in reach) {
      if (record.outcome === "won") found = true;
    } else if (key === "place" && reach.ids.includes(/** @type {string} */ (record.id))) {
      found = true;
    } else if (key === "look" && reach.name !== null && record.name === reach.name) {
      found = true;
    }
    for (const [k, v] of Array.isArray(item)
      ? item.map((entry, i) => [String(i), entry])
      : Object.entries(record))
      visit(v, k);
  };
  visit(value, "");
  return found;
}

/**
 * True when an odd action's answer is no ruling on its merits: its referee was unavailable, out of
 * budget or off; the game had already been won; another player's move or a runtime error
 * (snake_case codes such as `world_command_conflict`, or `http-<status>`) stopped it before the
 * referee was asked. Self-contained: the stop hook carries its source.
 * @param {{code?:unknown, reason?:unknown, text?:unknown}|null|undefined} said a shared outcome or
 *   a private refusal
 * @returns {boolean}
 */
export function notRuled(said) {
  const code = typeof said?.code === "string" ? said.code : "";
  return (
    [
      "unavailable",
      "referee-off",
      "referee-budget",
      "referee-unavailable",
      "spend-cap-reached",
      "won",
      "board-changed",
      "duplicate-action",
      "unknown-game",
    ].includes(code) ||
    code.includes("_") ||
    /^http-\d+$/u.test(code) ||
    [said?.reason, said?.text].some((reply) =>
      [
        "The referee is unavailable for this action.",
        "The referee could not decide this action.",
        "The referee has no budget left for this action.",
        "The referee is off for this game.",
        // A guest's answer words the same refusals for a player.
        "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
        "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
      ].includes(/** @type {string} */ (reply)),
    )
  );
}

/**
 * @typedef {{reach?:Reach, talk?:true, stay?:number, odd?:number}} Parts
 * @typedef {{name:string, input:any, answer:any, error:boolean, retried?:true}} Call name without
 *   the server prefix; answer null while the world has not answered
 * @typedef {{part:"place", place:string, met:boolean, call:number|null}
 *   | {part:"won", met:boolean, call:number|null}
 *   | {part:"talk", met:boolean, call:number|null}
 *   | {part:"stay", turns:number, stayed:number, met:boolean, call:number|null}
 *   | {part:"odd", actions:number, tried:number, unruled:number, met:boolean, call:number|null}}
 *   Progress tried: odd actions the world ruled on; unruled: those it answered without a ruling,
 *   as when its referee was unavailable, or left pending
 */

/**
 * How far calls went toward each part of a goal, in the order place or win, talk, stay, odd.
 * Self-contained apart from reachedIn and notRuled, as the stop hook carries their sources.
 * @param {Parts} parts
 * @param {Call[]} given
 * @returns {Progress[]}
 */
export function goalProgress(parts, given) {
  /** @param {unknown} value @param {(key:string, value:any) => void} visit */
  const walk = (value, visit) => {
    if (!value || typeof value !== "object") return;
    const entries = Array.isArray(value)
      ? value.map((item, i) => [String(i), item])
      : Object.entries(value);
    for (const [key, item] of entries) {
      visit(key, item);
      walk(item, visit);
    }
  };
  /** @param {Call} call */
  const status = (call) => call.answer?.outcome?.status;
  // A shared action the world left pending is settled by the shared_retry that passes its retry:
  // that retry stands for the action itself. A call whose result never came is no answer.
  /** @type {Map<string, Call>} */
  const pending = new Map();
  /** @type {(Call|undefined)[]} */
  const origins = [];
  const calls = given.map((call) => {
    const origin =
      (call.name === "shared_retry" || call.name === "play_act") &&
      typeof call.input?.retry === "string"
        ? pending.get(call.input.retry)
        : undefined;
    const retry = call.answer?.outcome?.retry;
    if (status(call) === "pending" && typeof retry === "string") pending.set(retry, origin ?? call);
    origins.push(origin);
    const error = call.error || call.answer === null || call.answer === undefined;
    return origin
      ? {
          ...call,
          name: origin.name,
          input: origin.input,
          retried: /** @type {const} */ (true),
          error,
        }
      : { ...call, error };
  });
  /** @param {Call} call */
  const refused = (call) =>
    call.answer?.refusal !== undefined || call.answer?.answer?.refusal !== undefined;
  /** @param {Call} call */
  const kind = (call) =>
    typeof call.input?.words === "string" ? "attempt" : call.input?.action?.kind;
  const self = new Set();
  for (const call of calls) {
    if (
      (call.name === "shared_join" || call.name === "play_start") &&
      typeof call.answer?.personaId === "string"
    )
      self.add(call.answer.personaId);
    walk(call.answer, (key, value) => {
      if (key === "guestId" && typeof value === "string") self.add(value);
    });
  }
  /** @param {Call} call */
  const spoke = (call) =>
    !call.error &&
    ((call.name === "play_act" &&
      ["say", "talk", "whisper"].includes(kind(call)) &&
      status(call) === "committed") ||
      ((call.name === "shared_say" || call.name === "shared_whisper") &&
        status(call) === "committed") ||
      (call.name === "act" && (kind(call) === "say" || kind(call) === "talk") && !refused(call)));
  /** @param {Call} call */
  const heard = (call) => {
    let found = false;
    walk(call.answer, (key, value) => {
      if (key !== "speech" || !Array.isArray(value)) return;
      for (const said of value)
        if (
          said?.kind !== "emote" &&
          typeof said?.text === "string" &&
          said.text.trim() &&
          typeof said.speaker?.id === "string" &&
          !self.has(said.speaker.id) &&
          said.speaker.name !== "you"
        )
          found = true;
    });
    return found;
  };
  /** @param {number} index */
  const at = (index) => (index < 0 ? null : index + 1);
  /** @type {Progress[]} */
  const progress = [];
  const { reach } = parts;
  let placeIndex = -1;
  if (reach) {
    const index = calls.findIndex((call) => {
      if (call.error) return false;
      if ("won" in reach && call.name.startsWith("play_"))
        return (
          call.name === "play_games" &&
          call.answer?.ended?.some((/** @type {any} */ game) =>
            game.players.some((/** @type {any} */ one) => one.you && one.result === "win"),
          )
        );
      return reachedIn(reach, call.answer);
    });
    if ("won" in reach) progress.push({ part: "won", met: index >= 0, call: at(index) });
    else {
      placeIndex = index;
      progress.push({ part: "place", place: reach.place, met: index >= 0, call: at(index) });
    }
  }
  if (parts.talk) {
    let spoken = false;
    let answered = false;
    const index = calls.findIndex((call) => {
      spoken ||= spoke(call);
      answered ||= heard(call);
      return spoken && answered;
    });
    progress.push({ part: "talk", met: index >= 0, call: at(index) });
  }
  if (parts.stay !== undefined) {
    const turns = parts.stay;
    let stayed = 0;
    let index = -1;
    calls.forEach((call, i) => {
      const waited =
        !call.error &&
        ((call.name === "shared_wait" &&
          status(call) === (call.retried ? "committed" : "waited")) ||
          (call.name === "play_act" && kind(call) === "wait" && status(call) === "waited") ||
          (call.name === "act" && kind(call) === "wait" && !refused(call)));
      if (!waited) return;
      if (
        reach &&
        !("won" in reach) &&
        (placeIndex < 0 || i < placeIndex || !reachedIn(reach, call.answer))
      )
        return;
      stayed += 1;
      if (stayed === turns) index = i;
    });
    progress.push({ part: "stay", turns, stayed, met: index >= 0, call: at(index) });
  }
  if (parts.odd !== undefined) {
    const actions = parts.odd;
    // An attempt counts once the world rules on it, allowing or refusing it on its merits.
    /** @param {Call} call */
    const unruledAnswer = (call) =>
      notRuled(
        call.name === "act"
          ? (call.answer?.refusal ?? call.answer?.answer?.refusal)
          : call.answer?.outcome,
      );
    let tried = 0;
    let unruled = 0;
    let index = -1;
    const answered = new Set();
    const waiting = new Set();
    calls.forEach((call, i) => {
      if (
        call.error ||
        !(
          call.name === "shared_attempt" ||
          ((call.name === "act" || call.name === "play_act") && kind(call) === "attempt")
        )
      )
        return;
      const attempt = origins[i] ?? given[i];
      if (answered.has(attempt)) return;
      if (status(call) === "pending") {
        waiting.add(attempt);
        return;
      }
      answered.add(attempt);
      waiting.delete(attempt);
      if (unruledAnswer(call)) unruled += 1;
      else if (++tried === actions) index = i;
    });
    unruled += waiting.size;
    progress.push({ part: "odd", actions, tried, unruled, met: index >= 0, call: at(index) });
  }
  return progress;
}

/**
 * Source of a Claude Code PostToolUse hook that records each world call beside itself and stops
 * the session once the calls so far meet every part of the goal.
 * @param {Parts} parts
 */
export function stopHookSource(parts) {
  return [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const parts = ${JSON.stringify(parts)};`,
    // The packed CLI is minified: bind each function to a fixed name, and goalProgress's
    // references to reachedIn and notRuled to whatever names the minifier gave them.
    `const reachedIn = ${reachedIn.toString()};`,
    ...(reachedIn.name === "reachedIn" ? [] : [`const ${reachedIn.name} = reachedIn;`]),
    `const notRuled = ${notRuled.toString()};`,
    ...(notRuled.name === "notRuled" ? [] : [`const ${notRuled.name} = notRuled;`]),
    `const goalProgress = ${goalProgress.toString()};`,
    'let input = "";',
    "for await (const chunk of process.stdin) input += chunk;",
    "let event = null;",
    "try { event = JSON.parse(input); } catch {}",
    "if (event && typeof event === 'object') {",
    "  const response = event.tool_response;",
    "  const blocks = Array.isArray(response?.content) ? response.content : response;",
    "  const text = Array.isArray(blocks) ? blocks[0]?.text : blocks;",
    "  let answer = null;",
    '  if (typeof text === "string") {',
    '    try { answer = JSON.parse(text.replace(/\\s*You have won\\.$/u, "")) ?? text; } catch { answer = text; }',
    '  } else if (blocks && typeof blocks === "object" && !Array.isArray(blocks)) answer = blocks;',
    "  const call = {",
    '    name: String(event.tool_name ?? "").replace(/^mcp__world__/u, ""),',
    "    input: event.tool_input ?? null,",
    "    answer,",
    "    error: answer?.ok === false,",
    "  };",
    '  const file = new URL("goal-calls.jsonl", import.meta.url);',
    '  appendFileSync(file, JSON.stringify(call) + "\\n");',
    "  const calls = [];",
    '  for (const line of readFileSync(file, "utf8").split("\\n")) {',
    "    if (!line) continue;",
    "    try { calls.push(JSON.parse(line)); } catch {}",
    "  }",
    "  if (goalProgress(parts, calls).every((part) => part.met))",
    '    process.stdout.write(JSON.stringify({ continue: false, stopReason: "The player met its goal." }));',
    "}",
    "",
  ].join("\n");
}
