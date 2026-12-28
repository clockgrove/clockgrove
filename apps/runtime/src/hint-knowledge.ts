import { lookAsVisitor } from "@clockgrove/kernel";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";

export function hintKnowledge({ sight, state, visitor }: SightedRead) {
  const { policy, observer, anchor, possessions } = sight;
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) return;
  const scene = livingLook({ state, sight, view });
  const seen = new Set([view.name]);
  const handles = new Set<string>();
  for (const item of [...scene.view.entities, ...scene.carried, ...scene.made]) {
    seen.add(item.name);
    handles.add(item.id);
  }
  for (const exit of scene.ways) seen.add(exit.name);
  for (const exit of view.exits) {
    if (exit.destination !== undefined) seen.add(exit.destination);
  }
  for (const crossing of observer.senses.crossings)
    if (crossing.personaId === visitor.personaId) seen.add(crossing.exit);
  const found = new Set<string>(
    observer.senses.discoveries
      .filter((d) => d.personaId === visitor.personaId)
      .map((d) => d.objectId),
  );
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const item of [...policy.entities, ...(policy.brought ?? [])]) {
    if (found.has(item.id)) seen.add(item.name);
    names.add(item.name);
    if (item.group) names.add(item.group);
    ids.add(item.id);
  }
  const exits = new Set<string>();
  for (const room of policy.spaces) {
    ids.add(room.id);
    names.add(room.name);
    for (const exit of room.exits) exits.add(exit.name);
  }
  return {
    visibleWays: scene.ways.map(({ name }) => ({ from: view.spaceId, exit: name })),
    seen: [...seen],
    unseen: [...new Set([...names, ...exits])].filter((name) => !seen.has(name)),
    ids,
    handles,
    names,
  };
}

// Separate characters in scripts where a name need not be separated by spaces.
function words(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])/gu,
      " $1 ",
    )
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
}

function wordForms(word: string) {
  if (!/^[a-z]+$/.test(word)) return [word];
  if (/[^aeiou]y$/.test(word)) return [word, word.slice(0, -1) + "ies"];
  return [word, word + (/(s|x|z|ch|sh)$/.test(word) ? "es" : "s")];
}

export function knownNames(text: string, knowledge: NonNullable<ReturnType<typeof hintKnowledge>>) {
  const { seen, unseen, ids, handles, names } = knowledge;
  const sentence = ` ${words(text)} `;
  const mentions = (name: string) => name !== "" && sentence.includes(` ${name} `);
  const known = new Set(seen.map(words));
  const literal = text.normalize("NFKC").toLowerCase();
  for (const id of ids) {
    if (handles.has(id)) continue;
    const key = words(id);
    // "Beacon Hall" may be public even though "beacon.hall" is private.
    if (
      mentions(key) &&
      (!known.has(key) ||
        (literal.includes(id.toLowerCase()) &&
          !seen.some((name) => name.toLowerCase() === id.toLowerCase())))
    )
      return false;
  }
  for (const match of sentence.matchAll(/ visitor (object|group) ([0-9]+)(?= )/g))
    if (!handles.has(`visitor-${match[1]}-${match[2]}`)) return false;
  const vocabulary = new Set([...known].flatMap((name) => name.split(" ").flatMap(wordForms)));
  for (const name of unseen) {
    const key = words(name);
    if (known.has(key)) continue;
    // The pickup instruction uses "up" even in worlds with an undiscovered upward exit.
    if (!names.has(name) && key === "up" && !sentence.replaceAll(" pick up ", " ").includes(" up "))
      continue;
    if (mentions(key)) return false;
    for (const word of key.split(" ")) {
      for (const form of wordForms(word)) {
        if (!vocabulary.has(form) && mentions(form)) return false;
      }
    }
  }
  return true;
}
