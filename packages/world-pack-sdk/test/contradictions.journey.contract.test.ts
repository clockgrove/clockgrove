// test-tier: 0
// test-seconds: 0.3
// test-claim: A pack that contradicts itself is refused naming every faulty entry and field together, and no sound neighbour.
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { decodeResource, encodeResource, validateWorldPack } from "../src/index.js";

// biome-ignore lint/suspicious/noExplicitAny: the pack is edited as untyped source.
type Json = any;
const root = join(import.meta.dirname, "../../../examples/world-packs/lighthouse-gallery");
const read = (path: string): Json => decodeResource(readFileSync(join(root, path)), path);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Validates the example with edited documents, and gives the refused paths. */
async function refused(edit: (docs: Json) => void, spoil?: (files: Json) => void) {
  const docs: Json = {};
  for (const path of globSync("**/*.json", { cwd: join(root, "resources") }))
    docs[path] = read(join("resources", path));
  const manifest = structuredClone(read("manifest.json"));
  edit(docs);
  const resources = Object.fromEntries(
    Object.entries(docs).map(([path, doc]) => [path, encodeResource(doc)]),
  );
  for (const entry of Object.values(manifest).flat() as Json[])
    if (entry?.sha256) entry.sha256 = sha256(resources[entry.path]!);
  spoil?.(resources);
  const commands: Json[] = manifest.capabilities.flatMap((one: Json) => one.commands);
  const result = await validateWorldPack(
    { manifest, resources, dependencyArtifacts: [] },
    {
      canonicalBytes: encodeResource,
      commandCatalog: commands.map(({ type, version }) => ({ type, version })),
      eventCatalog: ["weather.changed"],
      sha256: async (bytes) => sha256(bytes),
    },
  );
  if (result.ok) return [];
  const { message, path } = result.error;
  const lines = message.split("\n");
  return lines.length > 1 ? lines.map((line) => line.split(": ")[0]).sort() : [path];
}

const actor = (id: string) => `actors/${id}.json`;
const containment = { type: "clockgrove.containment", version: 1 };
const inside = (containerId: string) => [
  { ...containment, state: { kind: "object", capacity: 5, containerId } },
];
const at = (space: string) => ({ is: "player-in", space });
const ending = { name: "End", how: "How.", says: "Says.", result: "win" };
const hint = { nudge: "a", pointer: "b", answer: "c" };
const lock = { kind: "lock", withstands: 5 };
const strike = (targetId: string) => [{ use: "strike", targetId }];

const listed = (prefix: string, fields: string) =>
  fields.match(/\S+/gu)!.map((field) => prefix + field);

it("names every contradiction at once and blames no sound entry", async () => {
  expect(await refused(() => undefined)).toEqual([]);
  const paths = await refused((docs) => {
    const v = docs["policies/visitors.json"];
    v.unknownField = 1;
    v.entities[4].light = "yes";
    v.fastenings = [
      { ...lock, id: "a", on: { spaceId: "beacon.hall", exit: "north" }, keyId: "NOKEY" },
      { ...lock, id: "b", on: { spaceId: "beacon.hall", exit: "NOEXIT" }, keyId: "NOKEY" },
      { ...lock, id: "a", on: { entityId: "beacon.chair" }, keyId: "beacon.lamp" },
    ];
    v.structure = [
      { id: "beacon.chair", part: "post", bears: 1, restsOn: ["NOPART"] },
      { id: "NOTHING", part: "beam", bears: 1, restsOn: ["beacon.chair"] },
    ];
    v.knowHow = [
      { id: "k", name: "k", opens: strike("NOTHING") },
      { id: "l", name: "l", opens: strike("NOTHING"), readIn: ["NOTHING"] },
    ];
    const deck = { stream: "weather", deal: 1, outside: "count" };
    v.holdings = [
      { ...deck, id: "h", pieces: [{ id: "a", name: "A" }], deal: 5, game: "climb" },
      { ...deck, id: "i", pieces: [{ id: "b", name: "B" }], game: "NOGAME" },
      {
        ...deck,
        id: "j",
        pieces: [{ id: "c", name: "C" }],
        game: "cards",
        piles: [{ id: "table", face: "up" }],
      },
    ];
    const [climb] = v.games;
    const cards = structuredClone(climb);
    Object.assign(climb, { oops: 1, space: "NOROOM", players: { min: 3, max: 2 } });
    climb.start = { on: "event", type: "nosuch.event" };
    climb.score.points.push(
      { id: "p1", when: at("NOROOM") },
      { id: "p2", when: { is: "all", of: [at("NOROOM"), { is: "sensed", sound: "NOSOUND" }] } },
      { id: "p3", when: { is: "player-holds-piece", piece: "a" } },
      { id: "p4", when: { is: "earned", point: "p1" } },
    );
    climb.endings.push(
      { id: "e1", name: "End", says: "Says.", result: "win", when: at("NOROOM") },
      {
        ...ending,
        id: "e2",
        when: { is: "amount", thing: "beacon.larder", atLeast: 5, atMost: 2 },
      },
    );
    climb.hints = ["charts", "p1", "nopoint"].map((point) => ({ ...hint, point }));
    climb.needs = [
      { when: { kind: "moved", spaceId: "NOROOM" }, skill: "k", refusal: "No." },
      { when: { kind: "moved", spaceId: "beacon.gallery" }, skill: "NOLESSON", refusal: "No." },
      { when: { kind: "moved", spaceId: "NOROOM" }, skill: "l", refusal: "No." },
    ];
    Object.assign(cards, { id: "cards", start: { on: "players" } });
    cards.actRules = [
      { id: "r1", act: "fly", when: at("beacon.hall") },
      { id: "r2", act: "lay", pile: "NOPILE", when: { is: "move-is", pieces: ["c"] } },
      { id: "r3", act: "lay", when: { is: "player-laid", piece: "c", pile: "NOPILE" } },
    ];
    v.games.push(cards);
    docs[actor("chest")].overrides = inside("beacon.desk");
    docs[actor("desk")].overrides = inside("beacon.chest");
    docs[actor("axe-01")].overrides = inside("beacon.nothing");
    docs[actor("chair")].archetype.id = "beacon.nokind";
    docs[actor("chair")].placement.space.id = "beacon.noroom";
    docs[actor("chair")].capabilities = [0, 1].map(() => ({ id: "beacon.nocap", version: 1 }));
    docs["policies/behavior.json"].policy.ownership = {
      schemaVersion: 1,
      belongings: [
        { objectId: "NOTHING", owner: { kind: "character", objectId: "beacon.master" } },
        { objectId: "ALSO-NOTHING", owner: { kind: "character", objectId: "NOBODY" } },
      ],
    };
  });
  const visitors = `
    entities[4].light unknownField
    fastenings[0].keyId fastenings[1].keyId fastenings[1].on.exit fastenings[2].id
    structure[0].restsOn[0] structure[1].id
    knowHow[0].opens[0].targetId knowHow[1].opens[0].targetId knowHow[1].readIn[0]
    holdings[0].deal holdings[1].game
    games[0].oops games[0].space games[0].players.max games[0].start.type
    games[0].score.points[1].when.space games[0].score.points[2].when.of[0].space
    games[0].score.points[2].when.of[1].sound
    games[0].endings[1].how games[0].endings[1].when.space games[0].endings[2].when.atMost
    games[0].hints[2].point
    games[0].needs[0].when.spaceId games[0].needs[1].skill games[0].needs[2].when.spaceId
    games[1].actRules[0].act games[1].actRules[1].pile games[1].actRules[2].when`;
  const others = `
    policies[3]#policy.ownership.belongings[0].objectId
    policies[3]#policy.ownership.belongings[1].objectId
    policies[3]#policy.ownership.belongings[1].owner.objectId
    actors[6]#overrides[0].state.containerId actors[8]#overrides[0].state.containerId
    actors[9]#overrides[0].state.containerId
    actors[7]#definition.archetype actors[7].placement.space
    actors[7].capabilities[0] actors[7].capabilities[1]`;
  expect(paths).toEqual(
    [...listed("manifest.policies[5].", visitors), ...listed("manifest.", others)].sort(),
  );
});

it("lists wrong hashes, missing files and unreferenced files with the faults of the other files", async () => {
  const paths = await refused(
    (docs) => {
      docs[actor("glass")].capabilities = [{ id: "beacon.nocap", version: 1 }];
    },
    (files) => {
      files[actor("chair")] = files[actor("chest")];
      files[actor("desk")] = files[actor("chest")];
      delete files[actor("axe-01")];
      files["notes.json"] = files[actor("chest")];
    },
  );
  const files = "actors[10].capabilities[0] actors[6].sha256 actors[7].sha256 actors[9].path";
  expect(paths).toEqual([...listed("manifest.", files), 'resources["notes.json"]']);
});
