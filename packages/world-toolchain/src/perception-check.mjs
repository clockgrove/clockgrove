/*
 * Deterministic check that players were only told about what they could perceive. No model.
 *
 * Vocabulary: the pack's visitor policy entities and spaces ({id, name}; the policy is the one
 * whose resource has the visitor policy type), every {id, name} object in any `people` array of
 * any player's answers (a private look's own "you" entry gives no name), every joined guest's
 * personaId with its public name ("Guest <6 hex>", as the runtime names it) whether or not a
 * look listed it, and every player's own ids: its personaId and every string under a `guestId`
 * or `personaId` key in its answers.
 * Perceivable on a call: the id of every object with a string `id` anywhere in that answer,
 * every string under a `to`, `placeId` or `personId` key (so a visitor a perception names keeps
 * its name perceivable after it left the look), the player's own ids, the actor (first
 * whitespace-delimited token) of each `perceived` string in that answer, and the destination an
 * exit's description names ("It leads to <name>.", as a private look gives it) by name.
 * Narrative scanned: strings under `description`, `text`, `reason`, `observation`, `opening`,
 * `message` or `summary` keys and
 * each string of a `perceived` array, anywhere in the answer (an answer that is a plain string
 * is scanned whole, field "(text)"). In a `perceived` string the actor token is skipped. Speech
 * ("You said: …", "X said: …", "X whispered…: …", "X emoted: …") is scanned only before its
 * first colon, since the words after it are a player's, not the world's.
 * An entry is named when its id occurs as a whole token (not bounded by [\w.-], except that a
 * dot followed by no [\w-], as at a sentence's end, ends it) or its name as
 * whole words, case-insensitively. A name shared by several entries counts as perceived when
 * any of them is perceivable. Each (call, id) is reported once, with the first field naming it.
 */

/** @typedef {{id:string, name?:string}} Entry */
/** @typedef {{player:number, runId:string, call:number, tool:string, id:string, name:string|null, field:string}} Violation */

// VISITOR_POLICY_TYPE in packages/world-pack-sdk/src/visitor-policy.ts.
const visitorPolicyType = "clockgrove.visitor-policy";
const narrativeKeys = new Set([
  "description",
  "text",
  "reason",
  "observation",
  "opening",
  "message",
  "summary",
]);
// Keys under which an answer names the player itself.
const selfKeys = new Set(["guestId", "personaId"]);
// GUEST_PERSONA and publicVisitor in apps/runtime/src/world-commands.ts.
const guestPersona = /^persona-guest-([0-9a-f]{6})/u;
const speech =
  /^(You said|You whispered to [^:]*|You emoted|\S+ said|\S+ whispered[^:]*|\S+ emoted):/u;

/**
 * Reads the pack's visitor policy: the manifest policy whose resource has the visitor policy
 * type, as the pack validator identifies it, whatever its path. Undefined when there is none.
 * @param {string} packDir
 * @returns {Promise<any>}
 */
export async function readVisitorPolicy(packDir) {
  const { readPackDirectory } = await import("../../simulator/cli/pack-source.ts");
  const files = await readPackDirectory(packDir);
  const manifest = JSON.parse(new TextDecoder().decode(files.manifest));
  for (const entry of Array.isArray(manifest?.policies) ? manifest.policies : []) {
    if (typeof entry?.path !== "string") continue;
    const policy = JSON.parse(new TextDecoder().decode(files.resources[entry.path]));
    if (policy?.type === visitorPolicyType) return policy;
  }
  return undefined;
}

/**
 * Lists the {id, name} of every entity and space in a visitor policy.
 * @param {any} visitors
 * @returns {Entry[]}
 */
export function packVocabulary(visitors) {
  /** @type {Entry[]} */
  const entries = [];
  for (const entry of [visitors?.entities ?? [], visitors?.spaces ?? []].flat()) {
    if (typeof entry?.id === "string")
      entries.push({ id: entry.id, ...(typeof entry.name === "string" && { name: entry.name }) });
  }
  return entries;
}

/**
 * @param {{vocabulary:Entry[], players:{player:number, runId:string, personaId:string|null,
 *   calls:{name:string, answer:unknown}[]}[]}} input
 * @returns {Violation[]}
 */
export function checkPerception({ vocabulary, players }) {
  /** @type {Map<string, string|undefined>} */
  const names = new Map();
  const add = (/** @type {string} */ id, /** @type {unknown} */ name) => {
    if (!id) return;
    if (typeof name === "string" && name.trim()) names.set(id, name);
    else if (!names.has(id)) names.set(id, undefined);
  };
  for (const { id, name } of vocabulary) add(id, name);
  // Every joined guest has its public name whether or not a look listed it: "Guest 4bdb35".
  for (const { personaId } of players) {
    const short = personaId && guestPersona.exec(personaId)?.[1];
    if (short) add(/** @type {string} */ (personaId), `Guest ${short}`);
  }
  /** @type {Map<number, Set<string>>} the ids each player's answers give the player itself */
  const selves = new Map();
  for (const { player, personaId, calls } of players) {
    const self = new Set(personaId ? [personaId] : []);
    for (const { answer } of calls) {
      walk(answer, "", (key, value) => {
        if (selfKeys.has(key) && typeof value === "string" && value) self.add(value);
        if (key === "people" && Array.isArray(value))
          for (const person of value)
            if (typeof person?.id === "string")
              // A private look lists the guest itself as "you": that is no name of the world's.
              add(person.id, person.name === "you" ? undefined : person.name);
      });
    }
    for (const id of self) add(id, undefined);
    selves.set(player, self);
  }
  const entries = [...names].map(([id, name]) => ({
    id,
    name: name ?? null,
    // A dot ends the id when no id character follows it: "You see beacon.master." names it.
    idPattern: new RegExp(`(?<![\\w.-])${literal(id)}(?![\\w-]|\\.[\\w-])`, "iu"),
    namePattern: name ? new RegExp(`(?<!\\w)${literal(name)}(?!\\w)`, "iu") : null,
  }));
  /** @type {Violation[]} */
  const violations = [];
  for (const { player, runId, calls } of players) {
    calls.forEach(({ name: tool, answer }, index) => {
      const { perceivable, narrative, destinations } = read(answer);
      for (const id of selves.get(player) ?? []) perceivable.add(id);
      const perceivedNames = new Set([
        ...entries.filter((e) => e.name && perceivable.has(e.id)).map((e) => e.name?.toLowerCase()),
        ...destinations,
      ]);
      const reported = new Set();
      for (const { text, field } of narrative) {
        for (const entry of entries) {
          if (reported.has(entry.id) || perceivable.has(entry.id)) continue;
          const byId = entry.idPattern.test(text);
          const byName =
            !!entry.namePattern &&
            entry.namePattern.test(text) &&
            !perceivedNames.has(entry.name?.toLowerCase());
          if (!byId && !byName) continue;
          reported.add(entry.id);
          violations.push({
            player,
            runId,
            call: index + 1,
            tool,
            id: entry.id,
            name: entry.name,
            field,
          });
        }
      }
    });
  }
  return violations;
}

/** @param {unknown} answer */
function read(answer) {
  /** @type {Set<string>} */
  const perceivable = new Set();
  /** @type {{text:string, field:string}[]} */
  const narrative = [];
  /** @type {Set<string>} */
  const destinations = new Set();
  if (typeof answer === "string") {
    narrative.push({ text: answer, field: "(text)" });
    return { perceivable, narrative, destinations };
  }
  const visit = (
    /** @type {string} */ key,
    /** @type {unknown} */ value,
    /** @type {string} */ path,
  ) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const id = /** @type {{id?:unknown}} */ (value).id;
      if (typeof id === "string") perceivable.add(id);
    }
    if ((key === "to" || key === "placeId" || key === "personId") && typeof value === "string")
      perceivable.add(value);
    // A private look names an exit's destination only in its description: "It leads to <name>."
    const destination =
      key === "description" &&
      typeof value === "string" &&
      /(^|\.)exits\.\d+\.description$/u.test(path)
        ? /^It leads to (.+?)\.?$/u.exec(value.trim())?.[1]
        : undefined;
    if (destination) destinations.add(destination.toLowerCase());
    if (narrativeKeys.has(key) && typeof value === "string") {
      narrative.push({ text: spoken(value), field: path });
    }
    if (key === "perceived" && Array.isArray(value)) {
      value.forEach((line, i) => {
        if (typeof line !== "string") return;
        const actor = line.trim().split(/\s+/u)[0];
        if (actor) perceivable.add(actor);
        narrative.push({ text: spoken(line).slice(actor.length), field: `${path}.${i}` });
      });
    }
  };
  visit("", answer, "");
  walk(answer, "", visit);
  return { perceivable, narrative, destinations };
}

/**
 * The part of a string the world wrote: speech keeps only its attribution.
 * @param {string} text
 */
function spoken(text) {
  const trimmed = text.trim();
  return speech.test(trimmed) ? trimmed.slice(0, trimmed.indexOf(":")) : trimmed;
}

/**
 * Calls visit for every property and array element, depth first, with its dotted path.
 * @param {unknown} value
 * @param {string} path
 * @param {(key:string, value:unknown, path:string) => void} visit
 */
function walk(value, path, visit) {
  if (!value || typeof value !== "object") return;
  const entries = Array.isArray(value)
    ? value.map((item, i) => [String(i), item])
    : Object.entries(value);
  for (const [key, item] of entries) {
    const at = path ? `${path}.${key}` : key;
    visit(key, item, at);
    walk(item, at, visit);
  }
}

/** @param {string} text */
function literal(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
