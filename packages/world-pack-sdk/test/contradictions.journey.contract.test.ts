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

/** Adds a resource to one of the manifest's lists. */
const adder = (docs: Json, manifest: Json) => (list: string, id: string, doc: Json) => {
  const path = `${list}/${id}.json`;
  docs[path] = doc;
  manifest[list] ??= [];
  manifest[list].push({ id: `beacon.${id}`, version: 1, path, sha256: "x" });
};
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
          kind: "hours",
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
    const add = adder(docs, manifest);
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
    rules[0] rules[0]#rule.bindings rules[0]#rule.budget rules[0]#rule.condition
    rules[0]#rule.intents rules[0]#rule.schemaVersion rules[0]#rule.trigger spaces[1].parent spaces[2].parent
    spaces[3] spaces[3]#anchorGraph spaces[3]#frame.dimensions spaces[3]#regions[0].version
    traits[0] traits[0]#components["clockgrove.nosuch"] traits[0].traits[0].id
    traits[0].traits[0].version`;
  expect(paths).toEqual(listed("manifest.", faults).sort());
});

it("names every fault within a value that the domain or a contract decodes", async () => {
  const paths = await refused((docs, manifest) => {
    const add = adder(docs, manifest);
    const variable = (name: string) => ({ op: "variable", name });
    const both = (op: string, left: Json, right: Json) => ({ op, left, right });
    const no = { op: "literal", type: "boolean", value: false };
    // Neither the binding that cannot be read nor what uses it is a mismatch or an unknown name.
    add("rules", "rule", {
      schemaVersion: 1,
      id: "beacon.rule",
      version: 1,
      trigger: { kind: "schedule", everyMs: 0n, offsetMs: -1n },
      budget: { maxFanout: 0, maxDepth: 9, cooldownMs: 0n },
      bindings: [
        { name: "sum", expression: both("add", no, { op: "literal", type: "integer", value: 1 }) },
        { name: "Loud", expression: no },
        { name: "loud", expression: { op: "field", name: "x", type: "boolean" } },
      ],
      condition: both("and", variable("sum"), { op: "shout" }),
      intents: [
        { commandType: "", commandVersion: 0, payload: { a: variable("Loud"), "?": no, b: 5 } },
        { commandType: "world.nosuch", commandVersion: 1, payload: { a: both("lt", no, no) } },
      ],
    });
    const hall = docs["spaces/hall.json"];
    Object.assign(hall.frame, { version: 0, origin: [0n] });
    hall.frame.unit = { name: "", fractionalDigits: -1 };
    Object.assign(hall.regions[0], { version: 0, shape: { kind: "circle" }, oops: 1 });
    hall.anchorGraph = {
      graphId: "",
      version: 0,
      frameId: "beacon.hall",
      frameVersion: 1,
      anchors: [{ anchorId: "a", coordinates: [0n, 0n] }],
      edges: [{ from: "a", to: "b", cost: 0n }],
    };
    docs["traits/needs.json"].components["clockgrove.physics"] = {
      type: "clockgrove.physics",
      version: 1,
      state: {},
    };
    docs[actor("chair")].overrides = [
      { type: "clockgrove.containment", version: 1, state: { kind: "x", capacity: -1 } },
      { type: "clockgrove.shelter", version: 9, state: {} },
    ];
    const { policy } = docs["policies/behavior.json"];
    Object.assign(policy, { hungerWieght: 1, hungerPerInterval: -1 });
    policy.environment.wetThreshold = -1;
    policy.environment.phases[1].name = "";
    policy.wellbeing.criticalHealth = -1;
    Object.assign(policy.utility, { biteQuantity: 0, travelWeight: -1 });
    policy.surfaces = {
      schemaVersion: 2,
      budgets: { zones: 1, marksPerZone: 0 },
      channels: [{ id: "wear", max: 0, carried: 1, bands: [], recovery: { driver: "x" } }],
      zones: [{ id: "z", host: { kind: "region", regionId: "" }, channels: [], markCapacity: 5 }],
      interactions: [{ id: "i", effects: [], leavesMark: 1 }],
    };
    policy.ownership = { schemaVersion: 1, belongings: [{ objectId: "NOBODY", owner: null }] };
    policy.stances = {
      schemaVersion: 1,
      subjects: [
        { id: "s", about: ["NOTHING"], asked: ["a", "a"], facts: [] },
        { id: "s", about: [], asked: [], facts: [] },
      ],
      characters: [{ actorId: "NOBODY", believes: 5, subjects: [] }],
    };
    add("policies", "structural", {
      type: "clockgrove.structural-relationships",
      schemaVersion: 2,
      kinds: ["beacon.near", ""],
      relationships: [{ id: "", kind: "beacon.near", fromId: "beacon.desk", toId: "NOBODY" }],
      oops: 1,
    });
    add("policies", "successor", { type: "clockgrove.lifecycle-successor-policy", rule: "", x: 1 });
    add("policies", "deeds", {
      type: "clockgrove.deed-policy",
      schemaVersion: 2,
      confidence: { seen: -1, heard: 10001 },
      regard: { took: { fadesOverMs: 0, trust: 20000 }, sang: {} },
      encounters: ["sing", "dance"],
    });
    add("policies", "disclosure", {
      type: "clockgrove.disclosure-policy",
      schemaVersion: 2,
      actors: [
        { actorId: "NOBODY", withhold: [{ id: "A", kinds: ["song"], about: ["", "NOTHING"] }] },
        { actorId: "", withhold: 5 },
      ],
    });
    add("policies", "consolidation", {
      type: "clockgrove.consolidation-policy",
      schemaVersion: 2,
      consolidation: "maybe",
      optOutActors: ["NOBODY", ""],
      cadenceMs: 0,
      maxManifestItems: 1,
      maxDecisions: 1,
      modelAlias: "",
      confidenceThreshold: 1,
      jobCeilingMicrousd: 1,
      dailyBudgetMicrousd: 1,
      decayIntervalMs: 1,
      decayAmount: 1,
      accessibilityHorizonMs: 1,
      salienceFloor: 1,
      revisionLimit: 1,
    });
    const points = {
      initialConfidence: 1,
      testimonyConfidence: 1,
      reinforcement: 1,
      weakening: 1,
      contradictedBelow: 1,
      episodeMemoryValue: 1,
      assumedFreshness: 1,
    };
    add("policies", "beliefs", {
      type: "clockgrove.belief-policy",
      schemaVersion: 1,
      learning: "on",
      optOutActors: [],
      bindingLifetime: 1,
      ...points,
      guesses: [
        {
          id: "",
          actorIds: ["NOBODY"],
          when: [{ relation: "is-at", subjectId: "NOTHING", placeId: 5 }],
          conclude: { relation: "sings", subjectId: "NOTHING" },
          confidence: -1,
        },
        5,
      ],
    });
    add("policies", "weather", {
      type: "clockgrove.external-observation-policy",
      schemaVersion: 2,
      adapterId: "",
      adapterVersion: 1,
      sourceId: "s",
      principalId: "",
      maxAgeMs: -1,
      timeMapping: "wall",
      previewCapture: {
        spaceId: "NOWHERE",
        actorId: "",
        report: {
          schemaVersion: 1,
          adapterId: "a",
          sourceId: "",
          observedAt: "",
          rainIntensity: 1,
        },
      },
    });
    docs["policies/visitors.json"].narrator = {
      defaultId: "",
      voices: [
        { id: "v", style: "" },
        { id: "v", style: "s", pitch: 1 },
      ],
    };
  });
  const faults = `
    actors[7]#definition.overrides["clockgrove.containment"].state.capacity
    actors[7]#definition.overrides["clockgrove.containment"].state.kind
    actors[7]#definition.overrides["clockgrove.shelter"].version policies[10].cadenceMs
    policies[10].consolidation policies[10].modelAlias policies[10].optOutActors[0]
    policies[10].optOutActors[1] policies[10].schemaVersion
    policies[11].guesses[0].actorIds[0] policies[11].guesses[0].conclude.relation
    policies[11].guesses[0].conclude.subjectId policies[11].guesses[0].confidence
    policies[11].guesses[0].id policies[11].guesses[0].when[0].placeId
    policies[11].guesses[0].when[0].subjectId policies[11].guesses[1] policies[12].adapterId
    policies[12].maxAgeMs policies[12].previewCapture.actorId
    policies[12].previewCapture.report.observedAt policies[12].previewCapture.report.sourceId
    policies[12].previewCapture.spaceId policies[12].principalId policies[12].schemaVersion
    policies[12].timeMapping policies[3]#policy.environment.phases[1].name
    policies[3]#policy.environment.wetThreshold policies[3]#policy.hungerPerInterval
    policies[3]#policy.hungerWieght policies[3]#policy.ownership.belongings[0].objectId
    policies[3]#policy.stances.characters[0].actorId
    policies[3]#policy.stances.characters[0].believes
    policies[3]#policy.stances.subjects[0].about[0]
    policies[3]#policy.stances.subjects[0].facts policies[3]#policy.stances.subjects[1].about
    policies[3]#policy.stances.subjects[1].asked policies[3]#policy.stances.subjects[1].facts
    policies[3]#policy.stances.subjects[1].id policies[3]#policy.surfaces.channels[0].bands
    policies[3]#policy.surfaces.channels[0].carried
    policies[3]#policy.surfaces.channels[0].max
    policies[3]#policy.surfaces.channels[0].recovery.driver
    policies[3]#policy.surfaces.interactions[0].effects
    policies[3]#policy.surfaces.interactions[0].leavesMark
    policies[3]#policy.surfaces.schemaVersion policies[3]#policy.surfaces.zones[0].channels
    policies[3]#policy.surfaces.zones[0].host.regionId
    policies[3]#policy.surfaces.zones[0].markCapacity policies[3]#policy.utility.biteQuantity
    policies[3]#policy.utility.travelWeight policies[3]#policy.wellbeing.criticalHealth
    policies[5].narrator.defaultId policies[5].narrator.voices[0].style
    policies[5].narrator.voices[1].id policies[5].narrator.voices[1].pitch
    policies[6].kinds[1] policies[6].oops policies[6].relationships[0].id
    policies[6].relationships[0].toId policies[6].schemaVersion policies[7].rule policies[7].x
    policies[8].confidence.heard policies[8].confidence.seen policies[8].encounters[0]
    policies[8].encounters[1] policies[8].regard.sang policies[8].regard.took.fadesOverMs
    policies[8].regard.took.trust policies[8].schemaVersion policies[9].actors[0].actorId
    policies[9].actors[0].withhold[0].about[0] policies[9].actors[0].withhold[0].about[1]
    policies[9].actors[0].withhold[0].id policies[9].actors[0].withhold[0].kinds[0]
    policies[9].actors[1].actorId policies[9].actors[1].withhold policies[9].schemaVersion
    rules[0]#rule.bindings[0].expression.left rules[0]#rule.bindings[0].expression.right.value
    rules[0]#rule.bindings[1].name rules[0]#rule.budget.maxDepth
    rules[0]#rule.budget.maxFanout rules[0]#rule.condition.right
    rules[0]#rule.intents[0].commandType rules[0]#rule.intents[0].commandVersion
    rules[0]#rule.intents[0].payload.? rules[0]#rule.intents[0].payload.b
    rules[0]#rule.intents[1].commandType rules[0]#rule.intents[1].payload.a.left
    rules[0]#rule.intents[1].payload.a.right rules[0]#rule.trigger.everyMs
    rules[0]#rule.trigger.offsetMs spaces[0]#anchorGraph.edges[0].cost
    spaces[0]#anchorGraph.edges[0].to spaces[0]#anchorGraph.graphId
    spaces[0]#anchorGraph.version spaces[0]#frame.origin spaces[0]#frame.unit.fractionalDigits
    spaces[0]#frame.unit.name spaces[0]#frame.version spaces[0]#regions[0].oops
    spaces[0]#regions[0].shape.center spaces[0]#regions[0].shape.radius
    spaces[0]#regions[0].version traits[0]#components["clockgrove.physics"].state.breakable
    traits[0]#components["clockgrove.physics"].state.mass
    traits[0]#components["clockgrove.physics"].state.material
    traits[0]#components["clockgrove.physics"].state.movable
    traits[0]#components["clockgrove.physics"].state.shape`;
  expect(paths).toEqual(listed("manifest.", faults).sort());
});
