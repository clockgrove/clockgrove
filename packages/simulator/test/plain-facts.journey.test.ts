import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type FactProposalPort,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import { PACK_COMMANDS } from "../cli/commands/pack.js";
import { buildPorts } from "../cli/ports.js";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  examineText,
  type GameAnswer,
  seedGenesis,
} from "../src/index.js";
import { temporaryDirectory } from "./cli/helpers.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource, pinVisitorSeed } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const SECRET = "porcelain";
const OTHER_ROOM = "terracotta";
const text = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");

function scripted() {
  const requests: Parameters<FactProposalPort["propose"]>[0][] = [];
  const port: FactProposalPort = {
    budget: 100,
    propose: async (request) => {
      requests.push(request);
      if (request.subject !== "beacon.hammer") return { kind: "failed", code: "no-answer" };
      const values = {
        mass: 3000,
        size: "hand",
        material: "iron",
        holds: "juice",
        amount: 1,
        capacity: 2,
      };
      return { kind: "proposed", values: { ...values, condition: "chipped at the claw" } };
    },
  };
  return { requests, port };
}

async function build(source: unknown, factProposal?: FactProposalPort) {
  const built = await buildWorldPack(source, {
    ...packPorts,
    ...(factProposal && { factProposal }),
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.value;
}

type Seeded = Extract<Awaited<ReturnType<typeof seedGenesis>>, { ok: true }>["value"];

async function play(
  source: Awaited<ReturnType<typeof lighthouseSource>>,
  edit: (state: Seeded["bundle"]["state"]) => Seeded["bundle"]["state"] = (state) => state,
) {
  await pinVisitorSeed(source);
  const { artifact } = await build(source);
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const definition = {
    state: edit(seeded.value.bundle.state),
    policy: {
      ...policy,
      spaceDefinitions: validated.value.spaces,
      ...(validated.value.facts ? { facts: validated.value.facts } : {}),
    },
  } as const;
  const world = createPrivateGameWorld(definition, issuer);
  return { world, issuer, session: world.start(issuer) };
}

it("proposes a hammer's facts once, then tells a visitor only what they could sense", async () => {
  const source = await lighthouseSource((policy) => policy);
  const { requests, port } = scripted();
  const built = await build(source, port);
  const things = ["master", "larder", "cistern", "pilot", "lamp", "hammer", "desk", "chair"];
  const places = ["hall", "gallery", "tower", "store"];
  expect(requests.map(({ subject, kind }) => `${kind} ${subject}`)).toEqual([
    ...[...things, "chest", "axe-01", "glass"].map((id) => `thing beacon.${id}`),
    ...places.map((id) => `place beacon.${id}`),
  ]);
  expect(requests[5]).toEqual({
    subject: "beacon.hammer",
    kind: "thing",
    name: "Hammer",
    description: "A claw hammer with a worn ash handle.",
    facts: ["mass", "size", "condition", "heldBy", "restsOn", "bears", "moves"],
  });
  expect(built.facts).toHaveLength(101);
  expect(built.facts.filter(({ subject }) => subject === "beacon.hammer")).toEqual([
    { subject: "beacon.hammer", fact: "bears", status: "proposed" },
    {
      subject: "beacon.hammer",
      fact: "condition",
      status: "proposed",
      value: "chipped at the claw",
    },
    { subject: "beacon.hammer", fact: "heldBy", status: "proposed" },
    { subject: "beacon.hammer", fact: "mass", status: "proposed", value: 3000 },
    { subject: "beacon.hammer", fact: "moves", status: "proposed" },
    { subject: "beacon.hammer", fact: "restsOn", status: "proposed" },
    { subject: "beacon.hammer", fact: "size", status: "proposed", value: "hand" },
  ]);
  expect(built.facts.filter((entry) => entry.value !== undefined)).toHaveLength(3);
  for (const again of [port, scripted().port]) {
    expect((await build(built.source, again)).artifact).toEqual(built.artifact);
  }
  expect(requests).toHaveLength(15);

  const recorded = built.source as typeof source;
  const edits: Record<string, Partial<PlainFactRecord>> = {
    "beacon.hammer mass": { status: "confirmed" },
    "beacon.hammer size": { status: "confirmed", value: "palm" },
    "beacon.hammer condition": { status: "sealed" },
    "beacon.hammer restsOn": { status: "confirmed", value: "the flagstones" },
    "beacon.hall light": { status: "confirmed", value: "bright" },
    "beacon.hall weather": { status: "confirmed", value: "dry and still" },
    "beacon.hall ground": { status: "sealed", value: "worn flagstones" },
    "beacon.gallery weather": { status: "confirmed", value: OTHER_ROOM },
  };
  recorded.manifest.facts = [
    ...built.facts.flatMap((entry) => [
      { ...entry, ...edits[`${entry.subject} ${entry.fact}`] },
      ...(entry.subject === "beacon.hammer" && entry.fact === "mass"
        ? [
            {
              subject: entry.subject,
              fact: "material",
              status: "confirmed",
              value: SECRET,
              secret: true,
            },
          ]
        : []),
    ]),
    { subject: "visitor", fact: "senses", status: "sealed", value: ["sight", "touch", "hearing"] },
    { subject: "visitor", fact: "strength", status: "confirmed", value: "strong" },
  ];
  const { port: counted, requests: none } = scripted();
  await build(recorded, counted);
  expect(none).toEqual([]);

  const { world, session } = await play(recorded);
  const answers: GameAnswer[] = [session.read()];
  const start = answers[0]!;
  expect(start.facts).toEqual([
    {
      subject: "here",
      fact: "light",
      senses: ["sight"],
      value: "bright",
      words: "It is bright here.",
    },
    {
      subject: "here",
      fact: "weather",
      senses: ["sight", "hearing"],
      value: "dry and still",
      words: "Here it is dry and still.",
    },
    {
      subject: "here",
      fact: "ground",
      senses: ["sight", "touch"],
      value: "worn flagstones",
      words: "The ground here is worn flagstones.",
    },
    {
      subject: hammer,
      fact: "mass",
      senses: ["touch"],
      value: "light",
      words: "It is light in the hand.",
    },
    {
      subject: hammer,
      fact: "size",
      senses: ["sight", "touch"],
      value: "palm",
      words: "It would fit in a palm.",
    },
    {
      subject: hammer,
      fact: "condition",
      senses: ["sight", "touch"],
      value: "chipped at the claw",
      words: "It is chipped at the claw.",
    },
    {
      subject: hammer,
      fact: "restsOn",
      senses: ["sight"],
      value: "the flagstones",
      words: "It rests on the flagstones.",
    },
  ]);
  expect(examineText(start, hammer, "look")).toBe(
    "A claw hammer with a worn ash handle. It would fit in a palm. It is chipped at the claw. It rests on the flagstones.",
  );
  expect(examineText(start, hammer, "touch")).toBe(
    "It is light in the hand. It would fit in a palm. It is chipped at the claw.",
  );
  expect(examineText(start, hammer, "smell")).toBe("You smell nothing.");
  expect(examineText(start, hammer, "listen")).toBe("You hear nothing.");
  expect(examineText(start, undefined, "look")).toBe(
    "Wet coats hang beside the iron stairs. A blue door opens onto the gallery. It is bright here. Here it is dry and still. The ground here is worn flagstones.",
  );
  expect(examineText(start, undefined, "touch")).toBe("The ground here is worn flagstones.");
  expect(examineText(start, undefined, "listen")).toBe("Here it is dry and still.");
  expect(examineText(start, undefined, "smell")).toBe("You smell nothing.");

  const picked = session.act({ kind: "pickup", objectId: hammer });
  answers.push(picked, session.read());
  expect(picked.facts?.filter(({ senses }) => senses.includes("trying"))).toEqual([
    {
      subject: hammer,
      fact: "material",
      senses: ["trying"],
      value: SECRET,
      words: `It is made of ${SECRET}.`,
    },
  ]);
  expect(examineText(picked, hammer, "touch")).not.toContain(SECRET);
  const beforeGallery = text([answers, session.snapshot()]);
  expect(beforeGallery).not.toContain(OTHER_ROOM);
  const north = session.act({ kind: "move", exit: "north" });
  answers.push(north, session.read());
  expect(north.facts).toContainEqual({
    subject: "here",
    fact: "weather",
    senses: ["sight", "hearing"],
    value: OTHER_ROOM,
    words: `Here it is ${OTHER_ROOM}.`,
  });

  const told = answers.map(text);
  expect(told.map((text) => text.includes(SECRET))).toEqual([false, true, false, false, false]);
  expect(told.map((text) => text.includes(OTHER_ROOM))).toEqual([false, false, false, true, true]);
  const snapshot = session.snapshot();
  // The visitor's own feed, and the whole record.
  const feed = text([session.perceptions(), snapshot.journal]);
  for (const text of [...told, feed]) expect(text).not.toMatch(/3000|\d\s*g\b|grams/);
  expect(feed).not.toContain(SECRET);
  expect(feed).not.toContain(OTHER_ROOM);
  expect(world.replay(snapshot.journal)).toEqual(snapshot);
});

it("plays a pack that says nothing new exactly as before", async () => {
  const source = await lighthouseSource((policy) => policy);
  const plain = await build(source);
  expect(plain.facts).toEqual([]);
  const recorded = plain.source as typeof source;
  expect(recorded.resources).toBe(source.resources);
  expect(Object.hasOwn(recorded.manifest, "facts")).toBe(false);
  expect(Object.hasOwn(source.manifest, "facts")).toBe(false);
  const { port, requests } = scripted();
  expect((await build(source, { ...port, budget: 0 })).artifact).toEqual(plain.artifact);
  expect(requests).toEqual([]);
  const { session } = await play(source);
  const answers = [session.read(), session.act({ kind: "pickup", objectId: hammer })];
  for (const answer of answers) expect(Object.hasOwn(answer, "facts")).toBe(false);
});

it("asks again when the model would be asked about a renamed subject", async () => {
  const { port, requests } = scripted();
  await build(await lighthouseSource((policy) => policy), port);
  const renamed = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.hammer" ? { ...item, name: "Mallet" } : item,
    ),
  }));
  const asked = requests.length;
  await build(renamed, port);
  expect(requests.slice(asked).map(({ subject, name }) => `${subject} ${name}`)).toEqual([
    "beacon.hammer Mallet",
  ]);
});

const confirmed = (subject: string, fact: string, value: unknown, secret = false) =>
  ({ subject, fact, status: "confirmed", value, ...(secret && { secret }) }) as PlainFactRecord;

it("names facts by the scene's handles, in the dark too, and a lift tells only what it felt", async () => {
  const lit = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((item) => {
      if (item.id === "beacon.master") return { ...item, discoverBy: "listen" as const };
      if (item.id === "beacon.desk") return { ...item, name: "beacon.chair" };
      return item;
    }),
  }));
  lit.manifest.facts = [
    confirmed("beacon.chair", "condition", "rickety"),
    confirmed("beacon.chair", "material", SECRET, true),
    confirmed("beacon.hammer", "material", OTHER_ROOM, true),
  ];
  const { session } = await play(lit);
  const chair = session.scene().things.find(({ name }) => name === "Chair")!.id;
  expect(chair).toMatch(/^visitor-object-/);
  const start = session.read();
  expect(start.facts?.filter(({ fact }) => fact === "condition")).toEqual([
    {
      subject: chair,
      fact: "condition",
      senses: ["sight", "touch", "smell"],
      value: "rickety",
      words: "It is rickety.",
    },
  ]);
  expect(examineText(start, chair, "touch", session.scene().things)).toBe("It is rickety.");
  // "beacon.chair" names the desk now: lifting it tells nothing of the chair.
  const desk = decodeOpaqueId("beacon.chair", "ObjectId");
  expect(text(session.act({ kind: "pickup", objectId: desk }))).not.toContain(SECRET);
  expect(text(session.act({ kind: "pickup", objectId: hammer }))).toContain(OTHER_ROOM);
  // A refused lift touched nothing new.
  const again = session.act({ kind: "pickup", objectId: hammer });
  expect(again.refusal).toBeDefined();
  expect(again.facts?.some(({ senses }) => senses.includes("trying"))).toBeFalsy();

  const numb = await lighthouseSource((policy) => policy);
  numb.manifest.facts = [
    confirmed("beacon.hammer", "mass", 3000),
    confirmed("beacon.hammer", "material", SECRET, true),
    { subject: "visitor", fact: "senses", status: "sealed", value: [] },
  ];
  const unfeeling = (await play(numb)).session.act({ kind: "pickup", objectId: hammer });
  expect(unfeeling.inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(text(unfeeling)).not.toContain(SECRET);
  expect(unfeeling.facts ?? []).toEqual([]);

  const dark = await lighthouseSource((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, discoverBy: "touch" as const } : item,
    ),
  }));
  dark.manifest.facts = [
    confirmed("beacon.hammer", "mass", 3000),
    confirmed("beacon.hammer", "material", "iron"),
    confirmed("beacon.hammer", "size", "hand", true),
  ];
  const groping = (await play(dark)).session;
  const felt = groping.act({ kind: "touch" });
  const found = groping.scene().things.find(({ name }) => name === "Hammer")!;
  expect(felt.facts?.filter(({ subject }) => subject === found.id)).toEqual([
    {
      subject: found.id,
      fact: "mass",
      senses: ["touch"],
      value: "weighty",
      words: "It has some weight to it.",
    },
    {
      subject: found.id,
      fact: "material",
      senses: ["touch", "smell"],
      value: "iron",
      words: "It is made of iron.",
    },
  ]);
  expect(examineText(felt, found.id, "touch", groping.scene().things)).toBe(
    "It has some weight to it. It is made of iron.",
  );
  // Lifted by its public name, the secret is told under the handle the scene shows it by.
  const lifted = groping.act({ kind: "pickup", objectId: decodeOpaqueId("Hammer", "ObjectId") });
  expect(lifted.inventory.map(({ id }) => id)).toEqual([found.id]);
  expect(lifted.facts?.filter(({ senses }) => senses.includes("trying"))).toEqual([
    {
      subject: found.id,
      fact: "size",
      senses: ["trying"],
      value: "hand",
      words: "It is about the size of a hand.",
    },
  ]);
});

it("tells nothing of a thing out of reach, in another's chest or a closed one", async () => {
  const shared = await lighthouseSource((policy) => ({
    ...policy,
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((a) =>
        a.id === "beacon.chest-kind" ? { ...a, mobility: "space" as const } : a,
      ),
    },
    game: {
      visitors: { maximum: 2 },
      points: [{ id: "charts", when: { kind: "moved" as const, spaceId: "beacon.gallery" } }],
      win: { points: ["charts"] },
    },
  }));
  shared.manifest.facts = [
    confirmed("beacon.hammer", "mass", 3000),
    confirmed("beacon.hammer", "material", SECRET, true),
  ];
  const { world, issuer, session: ada } = await play(shared);
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  expect(examineText(bo.read(), hammer, "touch", bo.scene().things)).toBe(
    "It has some weight to it.",
  );
  expect(text(ada.act({ kind: "pickup", objectId: hammer }))).toContain(SECRET);
  const chest = decodeOpaqueId("beacon.chest", "ObjectId");
  expect(ada.act({ kind: "put", objectId: hammer, containerId: chest }).refusal).toBeUndefined();
  expect(ada.act({ kind: "pickup", objectId: chest }).refusal).toBeUndefined();
  const after = bo.read();
  expect(after.facts?.some(({ subject }) => subject === hammer)).toBeFalsy();
  expect(examineText(after, hammer, "touch", bo.scene().things)).toBeUndefined();
  // Bo's feed saw Ada lift, stow and carry the hammer; neither feed tells its secret or grams.
  const feeds = [bo.perceptions(), ada.perceptions()];
  expect(feeds[0]!.length).toBeGreaterThan(0);
  expect(text(feeds)).not.toMatch(new RegExp(`${SECRET}|3000|grams`));

  const closed = await lighthouseSource((policy) => ({
    ...policy,
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((a) =>
        a.id === "beacon.chest-kind"
          ? { ...a, container: { open: false } }
          : a.id === "beacon.hammer-kind"
            ? { ...a, mobility: "anchored" as const }
            : a,
      ),
    },
  }));
  closed.manifest.facts = [confirmed("beacon.hammer", "material", SECRET, true)];
  const { session: shut } = await play(closed, (state) => ({
    ...state,
    entities: state.entities.map((entity) =>
      entity.objectId === hammer
        ? { ...entity, containment: { ...entity.containment!, containerId: chest } }
        : entity,
    ),
  }));
  const tried = shut.act({ kind: "pickup", objectId: hammer });
  expect(tried.refusal).toBeDefined();
  expect(text(tried)).not.toContain(SECRET);
});

it("a claimed try at a lift tells what a plain lift does, and nothing when it misses", async () => {
  const tried = await lighthouseSource((policy) => ({
    ...policy,
    game: {
      points: [{ id: "charts", when: { kind: "moved" as const, spaceId: "beacon.gallery" } }],
      win: { points: ["charts"] },
      skillTests: [
        {
          id: "heft",
          act: { kind: "pickup", objectId: "beacon.hammer" },
          does: "Heft the hammer.",
          good: { happens: true, words: "You heft it cleanly." },
          fair: { happens: true, words: "You lift it." },
          poor: { happens: false, words: "It slips from your grip." },
        },
      ],
    },
  }));
  tried.manifest.facts = [confirmed("beacon.hammer", "material", SECRET, true)];
  const lift = { kind: "pickup", objectId: hammer } as const;
  const missed = (await play(tried)).session.act({ kind: "try", result: "poor", action: lift });
  expect(missed.skill).toMatchObject({ result: "poor", happens: false });
  expect(text(missed)).not.toContain(SECRET);
  const lifted = (await play(tried)).session.act({ kind: "try", result: "good", action: lift });
  expect(lifted.skill).toMatchObject({ result: "good", source: "app-claim", happens: true });
  expect(lifted.facts?.filter(({ senses }) => senses.includes("trying"))).toEqual([
    {
      subject: hammer,
      fact: "material",
      senses: ["trying"],
      value: SECRET,
      words: `It is made of ${SECRET}.`,
    },
  ]);
});

it("pack build asks the model the author configured, and nothing without one", async () => {
  const source = await lighthouseSource((policy) => policy);
  expect(buildPorts({}).factProposal).toBeUndefined();
  expect(() => buildPorts({ FACT_PROPOSAL_URL: "file:///model" })).toThrow(/http/);
  expect(() =>
    buildPorts({ FACT_PROPOSAL_URL: "https://m.example", FACT_PROPOSAL_BUDGET: "-1" }),
  ).toThrow(/nonnegative/);
  const sent: { url: string; body: { subject: string; name: string } }[] = [];
  const ports = buildPorts(
    { FACT_PROPOSAL_URL: "https://model.example/facts", FACT_PROPOSAL_BUDGET: "2" },
    async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ values: { size: "palm" } });
    },
  );
  const built = await buildWorldPack(source, ports);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  expect(sent.map(({ url }) => url)).toEqual(Array(2).fill("https://model.example/facts"));
  const asked = sent.map(({ body }) => body.subject);
  expect(
    built.value.facts
      .filter(({ fact, value }) => fact === "size" && value === "palm")
      .map(({ subject }) => subject),
  ).toEqual([...asked].sort());
});

it("the shipped pack build command asks the model FACT_PROPOSAL_URL names", async () => {
  const { manifest, resources } = await lighthouseSource((policy) => policy);
  const scratch = await temporaryDirectory();
  const pack = join(scratch.path, "pack");
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(pack, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  const command = PACK_COMMANDS.get("pack build")!;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    sent.push(url);
    return Response.json({ values: { size: "palm" } });
  });
  try {
    vi.stubEnv("FACT_PROPOSAL_URL", "file:///model");
    const refused = await command.run({ "--pack": pack, "--out": join(scratch.path, "bad") });
    expect(refused.refusal?.code).toBe("BAD_ENVIRONMENT");
    vi.stubEnv("FACT_PROPOSAL_URL", "https://model.example/facts");
    vi.stubEnv("FACT_PROPOSAL_BUDGET", "1");
    const built = await command.run({ "--pack": pack, "--out": join(scratch.path, "a") });
    expect(built.refusal).toBeNull();
    expect(sent).toEqual(["https://model.example/facts"]);
    const written = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
    expect(written.facts.filter(({ value }: PlainFactRecord) => value === "palm")).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await scratch.dispose();
  }
});
