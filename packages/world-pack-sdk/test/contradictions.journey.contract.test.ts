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
async function refused(edit: (docs: Json, manifest: Json) => void, spoil?: (files: Json) => void) {
  const docs: Json = {};
  for (const path of globSync("**/*.json", { cwd: join(root, "resources") }))
    docs[path] = read(join("resources", path));
  const manifest = structuredClone(read("manifest.json"));
  edit(docs, manifest);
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

it("names every fault within one manner and every duplicate in the manifest's lists", async () => {
  const twice = (list: Json[]) => list.push(structuredClone(list[0]));
  const paths = await refused((docs, manifest) => {
    docs["policies/visitors.json"].entities[0].manner = {
      home: "NOROOM",
      heeds: ["go", "fly", "go"],
      wants: ["beacon.hammer", 5, "NOTHING"],
      keeps: ["beacon.axe-01", "beacon.axe-01", "NOTHING"],
      declines: { help: ["sing"], line: "" },
      knew: [
        { question: "Why?", answer: "" },
        { question: "why?", answer: "So." },
        { question: "Who?", answer: "Me." },
      ],
      trusts: [
        { resident: "beacon.pilot", amount: 20000 },
        { resident: "NOBODY", amount: 1 },
      ],
      promise: { want: "beacon.axe-01", ask: "", kept: "Thanks.", unfasten: "NOLATCH" },
    };
    docs["policies/actor-commands.json"].commands = [0, 1].map(() => "world.weather.set");
    twice(manifest.actors);
    twice(manifest.spaces);
    twice(manifest.components);
    twice(manifest.randomStreams);
    twice(manifest.capabilities);
    twice(manifest.capabilities[0].commands);
    const id = "beacon.bang";
    manifest.assets = [{ id }, { id }];
    manifest.cueBindings = [0, 1].map(() => ({ cue: "sound", sound: id }));
    const command = { type: "world.weather.set", version: 2, payload: {} };
    manifest.seedCommands = [0, 1].map(() => ({ ...command, key: "beacon.rain" }));
    manifest.dependencies = [0, 1].map(() => ({
      id: "beacon.other",
      versionRange: ">=1.0.0 <2.0.0",
    }));
    const silk = { material: "silk", class: "rubber", classified: true };
    manifest.materialClasses = [silk, silk];
    manifest.elementClasses = [0, 1].map(() => ({ material: "silk", status: "proposed" }));
    const mass = { subject: "beacon.chair", fact: "mass", status: "sealed", value: 1000 };
    manifest.facts = [mass, mass];
  });
  const manner = `
    home heeds[1] heeds[2] wants[1] wants[2] keeps[1] keeps[2] declines.help[0] declines.line
    knew[0].answer knew[1].question trusts[0].amount trusts[1].resident promise.ask
    promise.unfasten`;
  const lists = `
    actors[11] spaces[4] components[7] randomStreams[1].name capabilities[1]
    capabilities[0].commands[1] assets[1] cueBindings[1] seedCommands[1].key dependencies[0]
    dependencies[1] materialClasses[1] elementClasses[1] facts[1] policies[4].commands[1]`;
  expect(paths).toEqual(
    [
      ...listed("manifest.policies[5].entities[0].manner.", manner),
      ...listed("manifest.", lists),
    ].sort(),
  );
});

it("reads every malformed entry of every manifest list before it stops", async () => {
  const paths = await refused((_, manifest) => {
    Object.assign(manifest, { version: "one", expectedSeedProjectionHash: "none" });
    Object.assign(manifest.actors[0], { id: "master", version: 0 });
    manifest.actors[2].version = 0;
    manifest.spaces[1].id = "gallery";
    Object.assign(manifest.randomStreams[0], { draws: -1, seed: "" });
    manifest.facts = [{ subject: "", fact: "NOFACT", status: "sealed" }];
    manifest.cueBindings = [{ cue: "smell", sound: "beacon.none" }];
  });
  const faults = `
    version expectedSeedProjectionHash actors[0].id actors[0].version actors[2].version spaces[1].id
    randomStreams[0].draws randomStreams[0].seed facts[0].subject facts[0].fact facts[0].value
    cueBindings[0].cue cueBindings[0].sound`;
  expect(paths).toEqual(listed("manifest.", faults).sort());
});

it("names every fault within one entry of the policy's other lists", async () => {
  const paths = await refused((docs) => {
    const v = docs["policies/visitors.json"];
    Object.assign(v, { harm: true, carrying: true });
    v.waters = [
      {
        spaceId: "beacon.hall",
        levels: ["dry", ""],
        level: -1,
        deepAt: 1,
        every: 0,
        driver: { fasteningId: "NOLATCH" },
        closes: [{ exit: "NOEXIT", above: -1 }],
      },
    ];
    v.standingSounds = [
      { id: "hum", spaceId: "NOROOM", radius: -1, description: "", stopped: "S.", returned: "R." },
    ];
    v.residentDecisions = [
      {
        id: "greet",
        actorId: "NOBODY",
        spaceId: "beacon.hall",
        when: { kind: "leave" },
        choices: [
          { id: "a", label: "", cue: "awe", effect: { kind: "go", exit: "NOEXIT" } },
          { id: "b", label: "B", effect: { kind: "say", line: "Hm." } },
        ],
        model: { alias: "", maxCostMicrousd: 0 },
        fallback: "b",
      },
    ];
    v.residentRounds = [
      {
        actorId: "NOBODY",
        startSpaceId: "beacon.hall",
        intervalMs: 0,
        repeat: "yes",
        steps: [{ kind: "give", objectId: 5, recipientId: "NOTHING" }],
      },
    ];
    v.stateConditions = [{ entityId: "NOTHING", state: "melted", actions: ["fly"], reason: "" }];
    v.rousing = [{ event: "", text: "", when: { cause: null } }];
    v.actLengths = { move: -1, take: null, drop: 1 };
    v.playerNeeds = {
      clothing: ["NOTHING", "beacon.chair", "NOTHING"],
      diagnosis: "NOLESSON",
      finalDeath: "yes",
      dangers: [{ spaceId: "NOROOM", warnings: [{ afterMs: 9, text: "" }], fatalAfterMs: 5 }],
      setback: { wakeSpaceId: "NOROOM", drop: ["NOTHING"], extinguish: 1, healthCost: 10000 },
      harmSteps: { blow: 0, fall: 1, battles: [{ gameId: "NOGAME", loss: 0 }] },
    };
    v.tiredness = { limit: 0, restMs: 0, warm: ["NOROOM"], easeOnEat: 1 };
    v.bringing = {
      level: "full",
      photograph: { becomes: "", needsLight: 1, perVisitor: 3, worldTotal: 2 },
      filters: { hate: 1, badLanguage: { words: ["dash", "", "Dash"] } },
    };
    v.mobility.archetypes.push({ id: "beacon.desk-kind", mobility: "sky" });
    v.mobility.acceptsGifts.push("NOBODY");
    v.commons = {
      builderRoles: [],
      residentRoles: ["world-guest", "world-guest"],
      claimable: ["NOROOM"],
      lots: ["beacon.tower"],
      materials: [{ id: "wood", name: "", quantity: 0 }],
      recipes: [
        { id: "hut", name: "", description: "D.", inputs: [{ material: "clay", quantity: 0 }] },
      ],
      settings: [
        {
          id: "bell",
          name: "",
          spaceId: "beacon.hall",
          dayLengthMs: 10,
          options: [{ id: "day", label: "", opensAtMs: 5, closesAtMs: 5 }],
          initial: "night",
          closedReason: "",
        },
      ],
      quorum: 1,
      claims: { standing: "falls", lapse: { afterMs: 1, warnMs: 2, tending: ["sing"] } },
    };
    v.entities[1].media = { kind: "film", description: "", file: "../a", needsLight: 1 };
  });
  const faults = `
    actLengths.move actLengths.take bringing.filters.badLanguage.words[1]
    bringing.filters.badLanguage.words[2] bringing.filters.hate bringing.photograph.becomes
    bringing.photograph.needsLight bringing.photograph.perVisitor commons.builderRoles
    commons.claimable[0] commons.claims.lapse.tending[0] commons.claims.lapse.warnMs
    commons.claims.standing commons.lots[0] commons.materials[0].name
    commons.materials[0].quantity commons.quorum commons.recipes[0].inputs[0].material
    commons.recipes[0].inputs[0].quantity commons.recipes[0].name commons.residentRoles[1]
    commons.settings[0].closedReason commons.settings[0].initial commons.settings[0].name
    commons.settings[0].options[0].closesAtMs commons.settings[0].options[0].label
    commons.settings[0].spaceId entities[1].media.assetId entities[1].media.description
    entities[1].media.file entities[1].media.needsLight mobility.acceptsGifts[1]
    mobility.archetypes[5].id mobility.archetypes[5].mobility playerNeeds.clothing[0]
    playerNeeds.clothing[2] playerNeeds.dangers[0].spaceId
    playerNeeds.dangers[0].warnings[0].afterMs playerNeeds.dangers[0].warnings[0].text
    playerNeeds.diagnosis playerNeeds.finalDeath playerNeeds.harmSteps.battles[0].gameId
    playerNeeds.harmSteps.battles[0].loss playerNeeds.harmSteps.blow playerNeeds.setback.drop[0]
    playerNeeds.setback.extinguish playerNeeds.setback.healthCost
    playerNeeds.setback.wakeSpaceId residentDecisions[0].actorId
    residentDecisions[0].choices[0].cue residentDecisions[0].choices[0].effect.exit
    residentDecisions[0].choices[0].label residentDecisions[0].model.alias
    residentDecisions[0].model.maxCostMicrousd residentDecisions[0].when.kind
    residentRounds[0].actorId residentRounds[0].intervalMs residentRounds[0].repeat
    residentRounds[0].steps[0].objectId residentRounds[0].steps[0].recipientId rousing[0].event
    rousing[0].text rousing[0].when.cause standingSounds[0].description standingSounds[0].radius
    standingSounds[0].spaceId stateConditions[0].actions[0] stateConditions[0].entityId
    stateConditions[0].reason stateConditions[0].state tiredness.easeOnEat tiredness.limit
    tiredness.restMs tiredness.warm[0] waters[0].closes[0].above waters[0].closes[0].exit
    waters[0].driver.fasteningId waters[0].every waters[0].level waters[0].levels[1]`;
  expect(paths).toEqual(listed("manifest.policies[5].", faults).sort());
});

it("names every fault within one resource, policy, migration and opening run", async () => {
  const paths = await refused((docs, manifest) => {
    const add = (list: string, id: string, doc: Json) => {
      const path = `${list}/${id}.json`;
      docs[path] = doc;
      manifest[list] ??= [];
      manifest[list].push({ id: `beacon.${id}`, version: 1, path, sha256: "x" });
    };
    const step = { key: "beacon.s", type: "world.weather.set", version: 2, payload: {} };
    const move = { id: "beacon.one", version: 1, fromPackVersion: "0.1.0", steps: [step] };
    add("migrations", "one", { ...move, fromPackVersion: "x", toPackVersion: "99.0.0", steps: [] });
    add("migrations", "two", { ...move, id: "beacon.two", toPackVersion: "0.5.0" });
    add("migrations", "three", { ...move, id: "beacon.not", toPackVersion: "0.5.0", steps: 5 });
    add("rules", "rule", { id: "beacon.not", version: 1 });
    manifest.openingRun = {
      durationMs: 0n,
      alternatives: [
        { id: "beacon.calm", skipRule: "", occurrence: 0 },
        { id: "beacon.calm", skipRule: "beacon.rule", occurrence: 1, oops: 1 },
      ],
    };
    Object.assign(docs["policies/clock.json"], { epoch: -1n, wallEpoch: "noon", time: "never" });
    Object.assign(docs["policies/crisis-referral.json"], { text: "", resource: "\0", oops: 1 });
    Object.assign(docs["policies/ai-disclosure.json"], { version: "v".repeat(300), text: "" });
    add("policies", "death", {
      type: "clockgrove.death-policy",
      schemaVersion: 2,
      privateMemories: "burn",
    });
    add("policies", "graph", {
      type: "clockgrove.graph-extraction-policy",
      extractor: "",
      extractorVersion: "1",
      claimConfidenceFloor: 20000,
      identityConfidenceFloor: 1,
      budgetMicrousd: 1,
      alias: {
        alias: "a",
        policyVersion: "1",
        maxInputTokens: 0,
        maxOutputTokens: 1,
        timeouts: { firstByteMs: 0, idleMs: 1, totalMs: 0 },
        routes: [{ id: "", provider: "other", model: "m", credential: null, priceUsdPerMTok: 5 }],
      },
    });
    add("policies", "ecology", {
      type: "clockgrove.ecology-envelope-policy",
      schemaVersion: 1,
      windowMs: 0,
      measures: { shelterUse: { min: 5, max: 1 } },
      controls: { shelterUse: "rule" },
    });
    // The lamp stands in the unread store: its place is not judged. The hall names that store.
    const store = docs["spaces/beacon.store.json"];
    Object.assign(store, { version: 2, anchorGraph: 5 });
    store.frame.dimensions = 7;
    store.regions[0].version = 0;
    docs["spaces/hall.json"].parent = { id: "beacon.store", version: 1 };
    docs["spaces/beacon.gallery.json"].parent = { id: "beacon.tower", version: 1 };
    docs["spaces/beacon.tower.json"].parent = { id: "beacon.gallery", version: 1 };
    docs[actor("lamp")].placement.space.id = "beacon.store";
    Object.assign(docs["traits/needs.json"], { version: 2, traits: [{ id: "", version: 0 }] });
    docs["traits/needs.json"].components["clockgrove.nosuch"] = {};
    Object.assign(docs["archetypes/desk.json"], { traits: 5, components: 5 });
    Object.assign(docs[actor("glass")], {
      id: "beacon.not",
      archetype: { id: "", version: 0 },
      traits: 5,
      capabilities: [{ id: "beacon.nocap", version: 1 }],
      initialGoals: "",
      lifecycle: { householdId: "", parentIds: 5, generation: -1, bornAt: 0 },
    });
    docs[actor("glass")].placement.coordinates = [1n, 2];
    docs[actor("pilot")].placement = { space: { id: "beacon.noroom", version: 1 }, coordinates: 5 };
  });
  const faults = `
    actors[4].placement.coordinates actors[4].placement.space
    actors[10] actors[10]#initialGoals actors[10]#lifecycle.bornAt actors[10]#lifecycle.generation
    actors[10]#lifecycle.householdId actors[10]#lifecycle.parentIds actors[10].archetype.id
    actors[10].archetype.version actors[10].capabilities[0] actors[10].placement.coordinates[1]
    actors[10].traits archetypes[6].components archetypes[6].traits
    migrations[0]#steps migrations[0].fromPackVersion migrations[0].toPackVersion
    migrations[2] migrations[2]#steps
    openingRun.alternatives[0].occurrence openingRun.alternatives[0].skipRule
    openingRun.alternatives[1].id openingRun.alternatives[1].oops openingRun.durationMs
    policies[0].oops policies[0].resource policies[0].text policies[1].text policies[1].version
    policies[2].epoch policies[2].time policies[2].wallEpoch
    policies[6].privateMemories policies[6].schemaVersion
    policies[7].alias.maxInputTokens policies[7].alias.routes[0].id
    policies[7].alias.routes[0].priceUsdPerMTok policies[7].alias.routes[0].provider
    policies[7].alias.timeouts.firstByteMs policies[7].alias.timeouts.totalMs
    policies[7].claimConfidenceFloor policies[7].extractor
    policies[8].controls.shelterUse policies[8].measures.averageUnmetNeeds
    policies[8].measures.dormantActivations policies[8].measures.eventVolume
    policies[8].measures.foodAvailability policies[8].measures.modelCalls
    policies[8].measures.population policies[8].measures.shelterUse.max
    policies[8].measures.storageGrowth policies[8].windowMs
    rules[0] rules[0]#rule.schemaVersion spaces[1].parent spaces[2].parent
    spaces[3] spaces[3]#anchorGraph spaces[3]#frame.origin spaces[3]#regions[0].version
    traits[0] traits[0]#components["clockgrove.nosuch"] traits[0].traits[0].id
    traits[0].traits[0].version`;
  expect(paths).toEqual(listed("manifest.", faults).sort());
});
