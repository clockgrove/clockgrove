/*
 * Deterministic check that players were only told about what they could perceive. No model.
 *
 * Vocabulary: the pack's visitor policy entities and spaces ({id, name}), every {id, name}
 * object in any `people` array of any player's answers, and every player's personaId.
 * Perceivable on a call: the id of every object with a string `id` anywhere in that answer,
 * every string under a `to` or `placeId` key, the player's own personaId, the actor (first
 * whitespace-delimited token) of each `perceived` string in that answer, and the destination an
 * exit's description names ("It leads to <name>.", as a private look gives it) by name.
 * Narrative scanned: strings under `description`, `text`, `reason` or `observation` keys and
 * each string of a `perceived` array, anywhere in the answer (an answer that is a plain string
 * is scanned whole, field "(text)"). In a `perceived` string the actor token is skipped. Speech
 * ("You said: …", "X said: …", "X whispered…: …", "X emoted: …") is scanned only before its
 * first colon, since the words after it are a player's, not the world's.
 * An entry is named when its id occurs as a whole token (not bounded by [\w.-]) or its name as
 * whole words, case-insensitively. A name shared by several entries counts as perceived when
 * any of them is perceivable. Each (call, id) is reported once, with the first field naming it.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** @typedef {{id:string, name?:string}} Entry */
/** @typedef {{player:number, runId:string, call:number, tool:string, id:string, name:string|null, field:string}} Violation */

const narrativeKeys = new Set(["description", "text", "reason", "observation"]);
const speech =
  /^(You said|You whispered to [^:]*|You emoted|\S+ said|\S+ whispered[^:]*|\S+ emoted):/u;

/**
 * Lists the {id, name} of every entity and space in the pack's visitor policy.
 * @param {string} packDir
 * @returns {Promise<Entry[]>}
 */
export async function packVocabulary(packDir) {
  const manifest = JSON.parse(await readFile(join(packDir, "manifest.json"), "utf8"));
  const policy = (Array.isArray(manifest?.policies) ? manifest.policies : []).find(
    (/** @type {any} */ entry) =>
      typeof entry?.path === "string" && entry.path.endsWith("visitors.json"),
  );
  if (!policy) return [];
  const visitors = JSON.parse(await readFile(join(packDir, "resources", policy.path), "utf8"));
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
  for (const { personaId, calls } of players) {
    if (personaId) add(personaId, undefined);
    for (const { answer } of calls) {
      walk(answer, "", (key, value) => {
        if (key === "people" && Array.isArray(value))
          for (const person of value)
            if (typeof person?.id === "string") add(person.id, person.name);
      });
    }
  }
  const entries = [...names].map(([id, name]) => ({
    id,
    name: name ?? null,
    idPattern: new RegExp(`(?<![\\w.-])${literal(id)}(?![\\w.-])`, "iu"),
    namePattern: name ? new RegExp(`(?<!\\w)${literal(name)}(?!\\w)`, "iu") : null,
  }));
  /** @type {Violation[]} */
  const violations = [];
  for (const { player, runId, personaId, calls } of players) {
    calls.forEach(({ name: tool, answer }, index) => {
      const { perceivable, narrative, destinations } = read(answer);
      if (personaId) perceivable.add(personaId);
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
    if ((key === "to" || key === "placeId") && typeof value === "string") perceivable.add(value);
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
