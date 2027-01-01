// test-tier: 1
// test-seconds: 20
// test-claim: Wickerfold's ink farm shows the visitor's crops, company and weather across days.
// test-reason: Advances the seeded village and renders the visitor's answers.
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { draw, readLook, type View } from "@clockgrove/media-factory/picture/index.js";
import { stripMoments } from "@clockgrove/media-factory/picture/painting.js";
import { XMLParser } from "fast-xml-parser";
import sharp from "sharp";
import { expect, it } from "vitest";
import { sha256Hex, type WorldState } from "../../../packages/domain/src/index.js";
import * as bodies from "../../../packages/kernel/src/visitor/bodies.js";
import { livingLook } from "../../../packages/kernel/src/visitor/living-look.js";
import { livingTurnAnswer } from "../../../packages/kernel/src/visitor/living-turn.js";
import { lookAsVisitor } from "../../../packages/kernel/src/visitor/scene.js";
import { runCommand } from "../../../packages/simulator/cli/args.js";
import { seededPack } from "../../../packages/simulator/src/genesis.js";
import { scenarioContext } from "../../../packages/simulator/src/scenario/context.js";
import { decodeScenario } from "../../../packages/simulator/src/scenario/document.js";
import { createPlanExecution } from "../../../packages/simulator/src/scenario/engine.js";
import { livingCommands } from "../../../packages/world-toolchain/src/living-checks.js";
import { seedPack } from "../../../packages/world-toolchain/src/play-world.js";
import { visitorPack } from "../../../packages/world-toolchain/src/visitor-pack.js";

const dir = resolve(import.meta.dirname, "../../../worlds/wickerfold");
const picture = resolve(dir, "picture");
const output = process.env.WICKERFOLD_OUTPUT;
const hours = {
  night: 1,
  day: 32,
  evening: 66,
  "night-rain": 73,
  "day-rain": 82,
  "evening-rain": 90,
};
const look = (await readLook(picture))!;
const { policy } = await visitorPack(dir);
const pieces = new Map([...look.pieces.values()].map((p) => [p.path, p.bytes]));

function observe(state: WorldState, turn: number) {
  const anchor = decodeOpaqueId("wick.village", "SpaceId");
  const guests = ["Ivy", "Pip", "Kit", "Fox"].map((name) => ({
    principalId: decodeOpaqueId(name, "PrincipalId"),
    personaId: decodeOpaqueId(name, "WorldPersonaId"),
    worldMembershipId: decodeOpaqueId(name, "WorldMembershipId"),
  }));
  for (const guest of guests)
    state = bodies.placeBody(
      state,
      guest,
      { kind: "joined", spaceId: anchor },
      decodeOpaqueId(guest.personaId, "EventId"),
      policy,
    );
  const player = guests[0]!;
  state = bodies.recordHolder(state, decodeOpaqueId("wick.flask", "ObjectId"), {
    kind: "persona",
    personaId: player.personaId,
  });
  const visitors = bodies.visitorsOf(state);
  const observer = { personaId: player.personaId, senses: bodies.sensesOf(visitors, player) };
  const possessions = visitors.held();
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) throw Error("No village");
  const scene = livingLook({ state, sight: { policy, anchor, possessions, observer }, view });
  const others = visitors
    .all()
    .filter((b) => b.spaceId === anchor && b.personaId !== player.personaId)
    .map((b) => ({ id: b.personaId, name: b.personaId, kind: "visitor" as const }));
  return { ...livingTurnAnswer(scene, state.worldId, player.personaId, 0, others), turn };
}

it("draws six moments and a return strip", async () => {
  const seeded = await seedPack(dir);
  if (!seeded.ok) throw Error(seeded.error.message);
  const { seed, source } = seeded;
  const pack = seededPack(seed)!;
  const scenario = decodeScenario({
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "farm",
    pack: { id: seed.bundle.artifact.packId, version: seed.bundle.artifact.version },
    rules: "off",
    recording: "summarised",
    steps: Object.entries(hours).map(([key, hour]) => ({
      kind: "advance",
      key,
      mode: "fast-forward",
      to: BigInt(hour) * 3600000n,
    })),
  });
  const execution = createPlanExecution(
    scenarioContext(source, pack, seed.bundle, scenario, async (bytes) => sha256Hex(bytes)),
    "main",
    "scenario.steps",
  );
  const panels = [];
  if (output) await mkdir(output, { recursive: true });
  for (const step of scenario.steps) {
    await execution.step(step);
    const { state } = await execution.snapshot();
    panels.push(observe(state, panels.length + 1));
  }
  // Living answers carry turn zero. Give the strip their observation order as the game sequence.
  const frames = stripMoments({ panels }, look.facts);
  if (typeof frames === "string") throw Error(frames);
  const images: Buffer[] = [];
  for (const [i, { view }] of frames.entries()) {
    const svg = draw(view, look);
    const name = scenario.steps[i]!.key;
    checkFrame(view, svg, name);
    const png = await sharp(Buffer.from(svg)).resize(780).png().toBuffer();
    images.push(png);
    if (output) await writeFile(resolve(output, `${name}.png`), png);
  }
  // Hours 1, 32, 66 and 90 are on four consecutive days.
  const days = images.filter((_, i) => i < 3 || i === 5);
  const strip = await sharp(days, { join: { across: 1 } })
    .png()
    .toBuffer({ resolveWithObject: true });
  expect(strip.info.width).toBe(780);
  if (output) await writeFile(resolve(output, "strip.png"), strip.data);
});

function checkFrame(view: View, svg: string, name: string) {
  type Layer = { x: string; y: string; width: string; height: string; href: string };
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });
  const { image, g }: { image: Layer[]; g: { title: string }[] } = parser.parse(svg).svg;
  const paths = new Map([...pieces].map(([path, b]) => [Buffer.from(b).toString("base64"), path]));
  const drawn = new Map(
    image.map((i) => [
      [Number(i.x) + Number(i.width) / 2, Number(i.y) + Number(i.height) / 2].join(),
      paths.get(i.href.split(",")[1]!),
    ]),
  );
  expect(drawn.get("768,512")).toBe(`pieces/village-${name}.png`);
  expect(view.people.filter((p) => p.kind === "visitor")).toHaveLength(3);
  expect(view.carried.map((p) => p.id)).toEqual(["wick.flask"]);
  expect(drawn.get(look.slots.carried[0]!.join())).toBe("pieces/flask.png");
  function at([x, y]: readonly [number, number]) {
    return drawn.get([768 + x, 512 + y].join());
  }
  expect(at(look.slots.you)).toBe("pieces/visitor-green.png");
  for (const [i, p] of view.people.entries()) {
    expect(at(look.slots.people[i]!)).toBe(
      p.kind === "visitor"
        ? "pieces/visitor-orange.png"
        : `pieces/grower-${look.families![p.id]}.png`,
    );
  }
  expect(view.things).toHaveLength(43);
  const caption = g.map((t) => t.title).join(" ");
  for (const { id, name } of view.things) {
    const facts = Object.fromEntries(
      (view.visibleFacts ?? []).filter((f) => f.subject === id).map((f) => [f.fact, f.value]),
    );
    const family = look.families![id];
    let file = family ?? id.slice(5);
    if (facts.growth) {
      const stage = facts.harvest === "bare" && facts.growth === "ripe" ? "picked" : facts.growth;
      file = `${family}-${stage}-${facts.soil}`;
      expect(facts.store).toBe(stage === "ripe" ? "not empty" : "empty");
    } else if (family === "barrel")
      file = `barrel-${facts.store === "partly full" ? "half" : facts.store}`;
    else if (family === "basket") file = facts.store === "empty" ? "basket-empty" : "basket-full";
    else if (facts.store)
      expect(caption).toContain(
        `${name.charAt(0).toUpperCase() + name.slice(1)}: ${facts.store === "not empty" ? "There is some left." : `It is ${facts.store}.`}`,
      );
    if (id === "wick.well" || id === "wick.weathervane") file = "blank";
    expect(at(look.spots![id]!), id).toBe(`pieces/${file}.png`);
  }
}

type Reading = { fact: string; value: string };
type Row = { id: string; fallback: boolean; piece: string } & (Reading | { readings: Reading[] });
it("checks the farm vocabulary against complete reachable readings", async () => {
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  const { result } = await runCommand(
    ["pack", "visible", "--pack", dir, "--look", resolve(picture, "look.json")],
    commands,
  );
  type Thing = { growth?: string[] };
  const { coverage, things } = result as { coverage: Row[]; things: Record<string, Thing> };
  const entries = new Map(
    coverage.map((row) => {
      const readings = "readings" in row ? row.readings : [row];
      return [[row.id, ...readings.map((r) => `${r.fact}=${r.value}`).sort()].join(), row];
    }),
  );
  function check(id: string, values: string[], file: string) {
    const key = [id, ...values.sort()].join();
    const row = entries.get(key);
    expect(row?.fallback, key).toBe(false);
    expect(look.pieces.get(row!.piece)?.path, key).toBe(`pieces/${file}.png`);
  }
  const crops = policy.entities.filter((e) => things[e.id]?.growth);
  expect(crops).toHaveLength(28);
  for (const { id, name, description } of crops) {
    const family = look.families![id]!;
    expect(`${name} ${description}`.toLowerCase()).toContain(family);
    for (const soil of ["dry", "wet"]) {
      for (const stage of [...things[id]!.growth!, "picked"]) {
        const bare = stage === "picked" || stage === "spoiled";
        const readings = [
          `soil=${soil}`,
          `growth=${stage === "picked" ? "ripe" : stage}`,
          `store=${stage === "ripe" ? "not empty" : "empty"}`,
        ];
        if (bare) readings.push("harvest=bare");
        check(id, readings, [family, stage, soil].join("-"));
      }
    }
  }
  for (const id of ["wick.barrel-row", "wick.barrel-lane"]) {
    for (const level of ["empty", "partly full", "full"])
      check(id, [`store=${level}`], `barrel-${level === "partly full" ? "half" : level}`);
  }
  for (let i = 1; i <= 4; i++) {
    check(`wick.basket-green-${i}`, ["store=empty"], "basket-empty");
    check(`wick.basket-green-${i}`, ["store=not empty"], "basket-full");
  }
  for (const [light, phase] of Object.entries({ dark: "night", dim: "evening", bright: "day" })) {
    for (const sky of ["clear", "rain"])
      check(
        "wick.village",
        [`light=${light}`, `sky=${sky}`],
        `village-${phase}${sky === "rain" ? "-rain" : ""}`,
      );
  }
  for (const row of coverage) {
    if (
      "fact" in row &&
      (row.fact === "activity" ||
        (row.fact === "store" && !/^wick\.(crop|basket|barrel)-/.test(row.id)))
    )
      expect(row.fallback, row.id).toBe(true);
  }
});

it("keeps the ink style and marks every painting", async () => {
  expect(look.style).toMatch(
    /Scratchy pen and ink.*Playful gothic.*Signs are black planks.*Villagers are small and round-eyed/,
  );
  const files = (await readdir(dir, { recursive: true })).filter((f) =>
    /\.(png|jpe?g|webp|svg)$/i.test(f),
  );
  expect(files.sort()).toEqual([...pieces.keys()].map((f) => `picture/${f}`).sort());
  for (const [path, bytes] of pieces) {
    const mark = (await sharp(bytes).metadata()).xmp?.toString();
    expect(mark, path).toContain(
      "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia",
    );
  }
});

it("keeps distinct crops clear of signs and other pieces", async () => {
  const crops = new Set<string>(); // 112px tokens at 780/1536 scale round to 57px.
  const occupied = new Map<number, string>();
  // Protect the lettering on the four painted boards in backdrop pixels.
  for (const [x, y, w, h] of [
    [38, 15, 470, 100],
    [60, 310, 250, 47],
    [66, 493, 330, 52],
    [68, 743, 318, 50],
  ] as const) {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) occupied.set(j * 1536 + i, "sign");
  }
  const spots = new Map(Object.entries(look.spots!));
  expect(spots.get("wick.well")).toEqual([0, -197]);
  look.slots.people.forEach((p, i) => spots.set(`person${i}`, p));
  spots.set("you", look.slots.you);
  const [cx, cy] = look.slots.carried[0]!;
  spots.set("held.flask", [cx - 768, cy - 512]);
  for (const [path, bytes] of pieces) {
    const img = sharp(bytes);
    if (/-(dry|wet)\.png$/.test(path))
      crops.add(sha256Hex(await img.clone().resize(57).raw().toBuffer()));
    if (path.includes("village") || path.includes("blank")) continue;
    const alpha = await img.ensureAlpha().extractChannel("alpha").raw().toBuffer();
    for (const [id, [x, y]] of spots) {
      const family = look.families![id] ?? id.slice(5);
      if (id.startsWith("person")) {
        if (!/grower|visitor-orange/.test(path)) continue;
      } else if (!path.startsWith(`pieces/${id === "you" ? "visitor-green" : family}`)) continue;
      // Union all variants in one slot. Only count pixels with majority coverage.
      for (let i = 0; i < alpha.length; i++) {
        if (alpha[i]! < 128) continue;
        const at = (512 + y - 75 + Math.floor(i / 112)) * 1536 + 768 + x - 56 + (i % 112);
        const prior = occupied.get(at);
        if (prior && prior !== id) throw Error(`${id} covers ${prior}`);
        occupied.set(at, id);
      }
    }
  }
  expect(crops.size).toBe(34);
});
