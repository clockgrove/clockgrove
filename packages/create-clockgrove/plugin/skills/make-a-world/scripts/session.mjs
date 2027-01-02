#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const triggers = {
  notes: "first-play",
  pictures: "look-refinement",
  art: "placeholder-art",
  sound: "silent-scene",
  github: "keep-backup",
  pendulum: "multi-step-change",
};
const root = await realpath(process.cwd());
const gitRoot = await realpath(
  execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
);
assert.equal(root, gitRoot, "Run from the world's Git root");
const file = path.join(root, ".clockgrove/make-a-world.json");
let [command, id, trigger] = process.argv.slice(2);
let state;
try {
  state = JSON.parse(await readFile(file, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT" || command !== "start") throw error;
  state = {
    format: "make-a-world/1",
    session: 0,
    reply: 0,
    offeredThisReply: null,
    offers: Object.fromEntries(
      Object.keys(triggers).map((name) => [
        name,
        { presentations: 0, used: false, lastSession: null },
      ]),
    ),
  };
}
assert.equal(state.format, "make-a-world/1", "Unknown session record");
for (const key of ["session", "reply"])
  assert(Number.isSafeInteger(state[key]) && state[key] >= 0, `Invalid ${key}`);
assert.deepEqual(Object.keys(state.offers).sort(), Object.keys(triggers).sort());
assert(state.offeredThisReply === null || Object.hasOwn(triggers, state.offeredThisReply));
for (const offer of Object.values(state.offers)) {
  assert(
    Number.isInteger(offer.presentations) && offer.presentations >= 0 && offer.presentations <= 2,
  );
  assert.equal(typeof offer.used, "boolean");
  assert(
    offer.lastSession === null ||
      (Number.isSafeInteger(offer.lastSession) &&
        offer.lastSession >= 0 &&
        offer.lastSession <= state.session),
  );
}
if (command === "offer-trigger") {
  trigger = id;
  const offerId = Object.keys(triggers).find((key) => triggers[key] === trigger);
  assert(offerId, "Unknown offer trigger");
  id = offerId;
  command = "offer";
}
let result;
switch (command) {
  case "read":
    console.log(JSON.stringify(state));
    process.exit(0);
    break;
  case "start":
    state.session += 1;
    state.reply += 1;
    state.offeredThisReply = null;
    break;
  case "begin-reply":
    state.reply += 1;
    state.offeredThisReply = null;
    break;
  case "offer": {
    assert(Object.hasOwn(triggers, id), "Unknown offer");
    assert.equal(trigger, triggers[id], "Offer trigger does not match");
    assert.equal(state.offeredThisReply, null, "One offer per reply");
    const offer = state.offers[id];
    assert(!offer.used, "Capability already used; answer explicit requests directly");
    assert(offer.presentations < 2, "Already offered and reminded; wait for an explicit request");
    offer.presentations += 1;
    offer.lastSession = state.session;
    state.offeredThisReply = id;
    result = { id, trigger, presentation: offer.presentations };
    break;
  }
  case "use":
    assert(Object.hasOwn(triggers, id), "Unknown offer");
    state.offers[id].used = true;
    break;
  default:
    throw new Error(
      "Use start, read, begin-reply, offer <id> <trigger>, offer-trigger <trigger>, or use <id>",
    );
}
assert(
  Number.isSafeInteger(state.session) && Number.isSafeInteger(state.reply),
  "Counter exhausted",
);
await mkdir(path.dirname(file), { recursive: true });
const temporary = await mkdtemp(path.join(path.dirname(file), ".make-a-world-"));
try {
  const next = path.join(temporary, "record.json");
  await writeFile(next, `${JSON.stringify(state, null, 2)}\n`);
  await rename(next, file);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
console.log(JSON.stringify(result ?? state));
