import { join } from "node:path";
import { decodeNarrator, selectNarratorVoice } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  seedGenesis,
} from "../src/index.js";
import { invoke } from "./cli/helpers.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";

const pack = "packages/simulator/test/fixtures/cave-engine";

it("brings both Bellwater treasures home without models and replays the journey", async () => {
  const { source } = await loadPack(join(REPO_ROOT, pack));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const { narrator, ...withoutNarrator } = policy;
  const offers = decodeNarrator(narrator);
  const documentary = {
    id: "documentary",
    style:
      "Formal British documentary commentary. Keep a measured pace and a dry wit. Let understatement do the work.",
  };
  expect(selectNarratorVoice(offers, "plain")).toEqual({
    id: "plain",
    style: "Use short, direct sentences and everyday words.",
  });
  expect(selectNarratorVoice(offers)).toEqual(documentary);
  expect(selectNarratorVoice(offers, "unlisted")).toEqual(documentary);
  expect(selectNarratorVoice(undefined)).toBeUndefined();
  expect(policy.game?.cave?.decisions).toMatchObject({
    tinker: { fixed: "collect" },
    hermit: { fixed: "request-fork" },
  });
  const issuer = { issue: () => ({ gameId: "bellwater", guestId: "guest" }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  );
  const cave = world.cave(issuer);
  const game = cave.start();
  const descriptions = new Map<string, string>();
  function act(command: string) {
    const result = game.act(command);
    if (!result.ok) throw new Error(`${command}: ${result.reason}`);
    const { place, description } = game.view();
    descriptions.set(place, description);
    return result.record;
  }
  function walk(...exits: string[]) {
    for (const exit of exits) {
      act(`go ${exit}`);
      expect(game.view().place).toBe(`bellwater.${exit}`);
    }
  }
  function refused(command: string, reason: string) {
    const before = game.view();
    expect(game.act(command)).toEqual({ ok: false, reason });
    expect(game.view()).toEqual(before);
  }

  expect(game.view()).toMatchObject({
    place: "bellwater.hut",
    light: "daylight",
    goal: "Bring the tide bell and the pearl stone home to the hut. Deposit each for one point.",
    score: 0,
    remaining: ["tide bell", "pearl stone"],
  });
  const request =
    "The tinker took my tuning fork for his choir. Listen by the seep and bring it back to me, will you?";
  expect(act("talk").events).toEqual([
    { kind: "speech", actorId: "bellwater.hermit", message: request },
    { kind: "walk", actorId: "bellwater.tinker", place: "bellwater.gallery" },
    {
      kind: "exchange",
      actorId: "bellwater.tinker",
      place: "bellwater.gallery",
      itemId: "bellwater.bell",
      trinketId: "bellwater.pin",
    },
  ]);
  act("take lantern");
  walk("mouth");
  refused("go stairs", "The stair gate is locked. Bring the key from the hut.");
  expect(act("listen").message).toBe("Sounds from the Choir of cups grow louder toward seep.");
  walk("seep");
  expect(act("listen").message).toBe("Sounds from the Choir of cups grow louder toward choir.");
  walk("choir");
  expect(game.view().visible).toEqual(["tuning fork", "tide bell"]);
  act("take tuning fork");
  act("take tide bell");
  walk("seep", "mouth", "hut");
  expect(act("return tuning fork").message).toBe(
    "Hear that low note? Take just the key and lantern up the stairs, past the ledge and gallery. Cross the span, carry the lit lantern through the kiln and melt the wax latch at the well for the pearl stone.",
  );
  act("take key");
  walk("mouth", "stairs", "ledge", "gallery");
  expect(game.view().visible).toContain("pin");
  walk("roost", "gallery");
  refused("go span", "The span can bear only two units of baggage. Leave the rest at the hut.");
  walk("ledge", "stairs", "mouth", "hut");
  act("deposit tide bell");
  expect(game.view()).toMatchObject({ score: 1, remaining: ["pearl stone"], load: 2 });
  walk("mouth", "stairs", "ledge", "gallery", "span");
  refused("go kiln", "Light your lantern before entering the dark.");
  act("light");
  walk("kiln");
  expect(game.view()).toMatchObject({ place: "bellwater.kiln", light: "lantern", lit: true });
  act("extinguish");
  expect(game.view()).toMatchObject({ place: "bellwater.kiln", light: "dark", lit: false });
  refused("go well", "Light your lantern before entering the dark.");
  act("light");
  walk("well");
  refused("go vault", "The wax latch seals the vault. Warm it with the lantern.");
  act("use lantern on wax latch");
  walk("vault");
  refused("Take the stone", "Which one? pearl stone or chalk stone?");
  act("take pearl stone");
  walk("well", "kiln", "span", "gallery", "ledge", "stairs", "mouth", "hut");
  act("deposit pearl stone");
  expect(game.view()).toMatchObject({ score: 2, credit: 2, remaining: [], won: true });
  expect(descriptions.size).toBe(12);
  expect(new Set(descriptions.values()).size).toBe(12);
  const journal = game.journal();
  const replay = cave.resume(game, journal);
  expect(replay.journal()).toEqual(journal);
  expect(replay.view()).toEqual(game.view());

  const silent = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...withoutNarrator, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  ).cave(issuer);
  const unstyled = silent.resume(game, journal);
  expect(unstyled.journal()).toEqual(journal);
  expect(unstyled.view()).toEqual(game.view());
});

it("finds a win from every reachable Bellwater position including tinker turns", async () => {
  const { run, envelope } = await invoke(["pack", "winnability", "--pack", pack]);
  expect(run.exitCode).toBe(0);
  expect(envelope.result).toMatchObject({
    positions: 46667,
    shared: { boards: 178726, simultaneous: 156262, simultaneousExchanges: 27048 },
  });
  // One route home, through all three guards, each the way the pack wrote it.
  const ways = [
    {
      past: "bellwater.gallery/span",
      by: "load",
      written: true,
      words: "The way span from Casting gallery lets you past carrying no more than 2.",
    },
    {
      past: "bellwater.mouth/stairs",
      by: "key",
      with: "bellwater.key",
      written: true,
      words: "The way stairs from Copper mouth lets you past with its key, the key.",
    },
    {
      past: "bellwater.well/vault",
      by: "tool",
      with: "bellwater.lantern",
      written: true,
      words: "The way vault from Well of seals opens with the lantern.",
    },
  ];
  expect((envelope.result as { routes: unknown }).routes).toEqual({
    goals: [
      {
        goal: "win",
        kind: "win",
        routes: [
          { written: true, ways, turns: 28, words: ways.map(({ words }) => words).join(" ") },
        ],
      },
    ],
    complete: true,
    checked: 46667,
    words: "These are all the routes to each goal.",
  });
});

it("carries a pack's declared name readings, and only those, in the answer's JSON", async () => {
  const { source } = await loadPack(join(REPO_ROOT, pack));
  const path = "policies/visitors.json";
  const raw = decodeResource(source.resources[path]!, path) as { entities: Record<string, any>[] };
  raw.entities.find(({ id }) => id === "bellwater.hermit")!.proper = true;
  raw.entities.find(({ id }) => id === "bellwater.lantern")!.article = "a";
  source.resources[path] = encodeResource(raw);
  const entry = source.manifest.policies.find((p: { path: string }) => p.path === path);
  entry.sha256 = await sha256Hex(source.resources[path]!);
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const issuer = { issue: () => ({ gameId: "bellwater", guestId: "guest" }) };
  const game = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  ).start(issuer);
  const json = (answer: unknown) => JSON.parse(JSON.stringify(answer));
  const lantern = {
    id: "bellwater.lantern",
    name: "lantern",
    article: "a",
    description: "The lamp has a flat copper foot for warming things.",
    lit: false,
  };
  const start = json(game.read());
  expect(start.people).toContainEqual({
    id: "bellwater.hermit",
    name: "hermit",
    kind: "inhabitant",
    proper: true,
  });
  expect(start.look.entities).toContainEqual(lantern);
  const key = start.look.entities.find(({ id }: { id: string }) => id === "bellwater.key");
  expect(key).toEqual({
    id: "bellwater.key",
    name: "key",
    description: "Green teeth match the gate at the mouth.",
  });
  const taken = json(
    game.act({ kind: "pickup", objectId: decodeOpaqueId("bellwater.lantern", "ObjectId") }),
  );
  expect(taken.inventory).toEqual([lantern]);
  // Another declared light source says it is out: only the lantern lights in a cave.
  const keyed = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...policy,
        entities: policy.entities.map((item) =>
          item.id === "bellwater.key" ? { ...item, light: true } : item,
        ),
        spaceDefinitions: validated.value.spaces,
      },
    },
    issuer,
  ).start(issuer);
  expect(json(keyed.read()).look.entities).toContainEqual({ ...key, lit: false });
});

it("plays Bellwater's structured session with guidance, guarded uses, points and live choices", async () => {
  const { source } = await loadPack(join(REPO_ROOT, pack));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const issuer = { issue: () => ({ gameId: "bellwater", guestId: "guest" }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  );
  const game = world.start(issuer);
  const ok = (action: GameAction) => {
    const answer = game.act(action);
    expect(answer.refusal).toBeUndefined();
    return answer;
  };
  const go = (...exits: string[]) => {
    for (const exit of exits) ok({ kind: "move", exit });
  };
  const take = (id: string) => ok({ kind: "pickup", objectId: decodeOpaqueId(id, "ObjectId") });
  ok({ kind: "talk", characterId: "bellwater.hermit" });
  take("bellwater.lantern");
  go("mouth");
  expect(ok({ kind: "listen" }).sounds).toEqual([
    "Sounds from the Choir of cups grow louder toward seep.",
  ]);
  go("seep", "choir");
  take("bellwater.fork");
  take("bellwater.bell");
  go("seep", "mouth", "hut");
  ok({
    kind: "give",
    objectId: decodeOpaqueId("bellwater.fork", "ObjectId"),
    characterId: "bellwater.hermit",
  });
  const cause = game.snapshot().journal.length + 1;
  expect(
    ok({ kind: "deposit", objectId: decodeOpaqueId("bellwater.bell", "ObjectId") }).score,
  ).toBe(1);
  expect(game.snapshot().journal.slice(cause - 1)).toContainEqual({
    kind: "point",
    id: "bellwater.bell",
    cause,
  });
  take("bellwater.key");
  go("mouth", "stairs", "ledge", "gallery", "span");
  ok({ kind: "light", target: decodeOpaqueId("bellwater.lantern", "ObjectId") });
  go("kiln", "well");
  const lantern = decodeOpaqueId("bellwater.lantern", "ObjectId");
  const latch = decodeOpaqueId("bellwater.latch", "ObjectId");
  const before = game.snapshot().journal;
  const unknown = decodeOpaqueId("wax latch", "ObjectId");
  expect(
    game.act({ kind: "use", toolId: lantern, targetId: unknown, use: "open" }).refusal?.code,
  ).toBe("unknown-target");
  expect(
    game.act({ kind: "use", toolId: lantern, targetId: latch, use: "consume" }).refusal?.code,
  ).toBe("target-unsupported");
  expect(game.snapshot().journal).toEqual(before);
  ok({ kind: "use", toolId: lantern, targetId: latch, use: "open" });
  go("vault");

  const live = world.start(issuer);
  const talk: GameAction = { kind: "talk", characterId: "bellwater.hermit" };
  const decisions = await live.decide!(talk, async (point) =>
    point.pointId === "hermit.trust" ? "trust" : "pass",
  );
  const talked = live.act(talk, decisions);
  expect(talked.speech?.[0]?.text).toMatch(/^I trust you[.]/u);
  // The tinker passes in the gallery, out of the player's sight.
  expect(talked.explanations).toEqual(["The hermit trusts you."]);
  const resumed = world.resume(issuer, live.snapshot().journal);
  expect(resumed.explanations!(2)).toEqual(talked.explanations);
  expect(resumed.explanations!(2, "operator")?.[2]).toBe(
    "bellwater.tinker (Model choice): Leave everything in place.",
  );
  expect(resumed.snapshot()).toEqual(live.snapshot());
});

it("guarantees both treasures against the worst legal Bellwater decisions", async () => {
  const { run, envelope } = await invoke(["pack", "winnability-worst-case", "--pack", pack]);
  expect(run.exitCode).toBe(0);
  // Sixteen moves to the vault and back, four more for the choir detour,
  // four pickups, two deposits, lighting the lantern and opening the latch.
  expect(envelope.result).toMatchObject({ turns: 28 });
});
