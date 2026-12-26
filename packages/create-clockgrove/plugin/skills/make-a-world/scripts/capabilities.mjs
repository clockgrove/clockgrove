#!/usr/bin/env node
import { readFile } from "node:fs/promises";

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${field} must be non-empty text`);
}

const identifier = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u;

function catalogue(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error("Expected a non-empty catalogue");
  const byId = new Map();
  const claims = new Map();
  const components = new Set();
  for (const [index, entry] of entries.entries()) {
    requireText(entry?.id, `entry ${index} id`);
    const { id, component, requirements, status } = entry;
    if (!identifier.test(id)) throw new Error(`Invalid capability id: ${id}`);
    if (byId.has(id)) throw new Error(`Duplicate capability id: ${id}`);
    for (const key of ["name", "description", "component"]) requireText(entry[key], `${id}.${key}`);
    if (components.has(component)) throw new Error(`Duplicate component: ${component}`);
    components.add(component);
    if (!Array.isArray(requirements) || !requirements.length)
      throw new Error(`${id} needs requirements`);
    for (const requirement of requirements) requireText(requirement, `${id}.requirements`);
    if (status !== "supported" && status !== "known, not yet supported")
      throw new Error(`Invalid status for ${id}`);
    if (!Array.isArray(entry.behaviours) || !entry.behaviours.length)
      throw new Error(`${id} needs behaviours`);
    for (const behaviour of entry.behaviours) {
      requireText(behaviour, `${id}.behaviours`);
      if (!identifier.test(behaviour)) throw new Error(`Invalid behaviour for ${id}: ${behaviour}`);
      const previous = claims.get(behaviour);
      if (previous && previous.status !== status)
        throw new Error(`Conflicting support for ${behaviour}: ${previous.id} and ${id}`);
      claims.set(behaviour, entry);
    }
    for (const client of ["three.js", "Godot"]) {
      for (const key of ["library", "licence", "handling"]) {
        requireText(entry.clients?.[client]?.[key], `${id}.${client}.${key}`);
      }
    }
    byId.set(id, entry);
  }
  return byId;
}

/** @param {string[]} args */
async function main([command, ...ids]) {
  const file = new URL("../references/capabilities.json", import.meta.url);
  const byId = catalogue(JSON.parse(await readFile(file, "utf8")));
  if (command === "check" && !ids.length) return;
  if (command !== "plan") throw new Error("Usage: capabilities.mjs check | plan [id ...]");
  /** @type {{ declarations: object[], unsupported: object[] }} */
  const plan = { declarations: [], unsupported: [] };
  for (const id of new Set(ids)) {
    const entry = byId.get(id);
    if (!entry) throw new Error(`Unknown capability: ${id}`);
    if (entry.status === "supported") plan.declarations.push(entry);
    else plan.unsupported.push(entry);
  }
  console.log(JSON.stringify(plan));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
