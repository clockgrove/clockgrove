// test-tier: 1
// test-seconds: 40
// test-claim: A living visitor gets firsthand causes before a checked, reusable comic with private gaps and budget fallback.
// test-reason: Two players, journal replay and metered factory commands share a PostgreSQL world.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local database helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { guestScope, guestWorlds, pair } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("paints only the visitor's witnessed causes and reuses the paid strip", async ({
  onTestFinished,
}) => {
  const chair = "beacon.chair",
    desk = pair.targetId,
    chest = "beacon.chest",
    axe = "beacon.axe-01",
    hammer = pair.toolId;
  const gap = "Something happened that you didn't see.";
  const crack = "Chair was whole. It was hit. Chair became cracked.";
  const broken = "Chair was cracked. It was hit. Chair became broken.";
  const fall = "Desk was standing. It fell after Chair gave way. Desk became fallen.";
  const dropped = "Chest was standing. It fell after Desk gave way. Chest became fallen.";
  const smashed = "Chest was whole. It was hit. Chest became broken.";
  const thing = (words: string) => ({ kind: "thing", words });
  const panel = (caption: string, ...pieces: object[]) => ({ caption, mystery: false, pieces });
  const mystery = { caption: gap, mystery: true, pieces: "nothing" };
  const board = JSON.stringify({
    panels: [
      panel(
        "Ann hit the Jar with the Spoon.",
        { kind: "person", words: "Ann" },
        thing("Jar"),
        thing("Spoon"),
      ),
      mystery,
      panel("The Lid is here. It is marked.", thing("Lid")),
    ],
  });
  const single = ["Chair was whole.", "It was hit.", "Chair became cracked."];
  const chairPanels = single.map((line) => panel(line, thing("Chair")));
  const first = [panel(crack, thing("Chair")), mystery, panel(crack, thing("Chair"))];
  const { factory, inputs, results } = recordedFactory({
    allowance: 188000 + 2 * 44000, // Two extra recorded short strips at 44,000 microdollars each.
    readings: [
      board,
      JSON.stringify({ panels: chairPanels }),
      board,
      JSON.stringify({ panels: [...chairPanels.slice(1), mystery] }),
      board,
      JSON.stringify({ panels: first }),
      board,
      JSON.stringify({
        panels: [
          ...first.slice(1),
          panel(broken, thing("Chair")),
          panel(fall, thing("Desk")),
          panel(dropped, thing("Chest")),
          panel(smashed, thing("Chest")),
        ],
      }),
    ],
  });
  const release = Promise.withResolvers<void>();
  const command = factory.mediaCommand;
  factory.mediaCommand = async (...args) => {
    await release.promise;
    return command(...args);
  };
  const {
    world,
    call,
    fixture,
    client: app,
  } = await (await guestWorlds(onTestFinished))("why", true, undefined, {
    ...factory,
    time: "play",
    steadyWeather: true,
    facts: [
      ...[
        [axe, 1500, "wood"],
        [chair, 6000, "oak"],
        [chest, 2000, "glass"],
        [desk, 5000, "wood"],
        [hammer, 3000, "iron"],
      ].flatMap(([subject, mass, material]) => [
        { subject, fact: "mass", value: mass },
        { subject, fact: "material", value: material },
      ]),
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ].sort((a, b) => String(a.subject).localeCompare(String(b.subject))),
    policy: {
      livingOnly: true,
      allowedMedia: ["picture", "comic_strip"],
      guestMedia: ["picture", "comic_strip"],
      maximumPlayers: 4,
      structure: [
        { id: chair, part: "post", bears: 30000 },
        { id: desk, part: "panel", restsOn: [chair], bears: 20000 },
        { id: chest, part: "panel", restsOn: [desk], bears: 0 },
      ],
    },
  });
  const join = async (name: string) => (await call("play_join", { name })).value.token;
  const actor = await join("Ada"),
    friend = await join("Bo"),
    away = await join("Cy");
  const play = async (token: string, action: object) => {
    const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
    let outcome = await act(action);
    if (outcome?.confirm) outcome = await act({ ...action, confirm: outcome.confirm });
    expect(outcome).toMatchObject({ status: "committed" });
  };
  const client = new WorldClient(world.origin);
  const scope = decodeBrowserScope(await guestScope(world.origin, friend));
  const why = (id: string, token = friend) =>
    client.readWhyComic({ scope, credential: async () => token }, id, { draw: true });
  const hit = { kind: "hit", targetId: chair, toolId: hammer };
  await play(actor, { kind: "carry", act: "pickup", thingId: hammer });
  const tools = await database.discoverPostgresTools();
  const charge = async () =>
    Number(
      await database.psqlQuery(
        tools,
        fixture!.environment,
        "SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'",
      ),
    );
  const empty = await why(chair);
  const unseen = { reasonCode: "nothing", reason: "You didn't see any changes." };
  expect(await empty.strip).toEqual(unseen);
  await play(away, { kind: "go", exit: "north" });
  await play(actor, hit);
  await play(away, { kind: "go", exit: "south" });
  const missed = await why(chair, away);
  expect(missed.steps).toEqual([{ kind: "missed" }]);
  expect(missed.captions).toEqual([gap]);
  expect(missed.reason).toBe(unseen.reason);
  expect(await missed.strip).toEqual(unseen);
  const short = await why(chair);
  expect(short.captions).toEqual(single);
  release.resolve();
  const one = await short.strip;
  expect(one, JSON.stringify(results)).toMatchObject({
    madeBy: "ai",
    alt: "Made by AI. A comic strip of 3 panels. 1. Chair was whole. 2. It was hit. 3. Chair became cracked.",
  });
  const initial = await charge();
  const offered = await call("play_why", { token: friend, thing: chair, strip: true });
  const expected = single.map((caption) => ({ caption, thing: "Chair" }));
  expect(inputs[0]?.chain.moments).toEqual(expected);
  expect(offered.value.key).toBe(
    createHash("sha256").update(JSON.stringify(expected)).digest("hex"),
  );
  expect(initial).toBeGreaterThan(0);
  expect(await (await why(chair)).strip).toEqual(one);
  expect(await charge()).toBe(initial);
  expect(inputs).toHaveLength(1);
  await play(friend, { kind: "go", exit: "north" });
  await play(actor, { ...hit, kind: "mend", materialId: axe });
  await play(friend, { kind: "go", exit: "south" });
  const mixed = await why(chair);
  expect(mixed.captions).toEqual(["It was hit.", "Chair became cracked.", gap]);
  expect(await mixed.strip).toMatchObject({
    madeBy: "ai",
    alt: `Made by AI. A comic strip of 3 panels. 1. It was hit. 2. Chair became cracked. 3. ${gap}`,
  });
  expect(inputs[1]?.chain.moments).toEqual([
    { caption: "It was hit.", thing: "Chair" },
    { caption: "Chair became cracked.", thing: "Chair" },
    { missed: true },
  ]);
  expect(JSON.stringify(inputs[1])).not.toContain(axe);
  const both = await call("play_why", { token: actor, thing: chair, strip: true });
  expect(both.value.captions).toEqual([
    "It was hit with Hammer.",
    "Chair became cracked.",
    "It was mended with Axe.",
    "Chair became whole.",
  ]);
  await play(actor, { kind: "say", text: "I mended the chair using beacon.axe-01." });
  await play(actor, hit);
  const answer = await why(chair);
  expect(answer.steps).toEqual([
    expect.objectContaining({ from: "whole", how: "blow", to: "cracked" }),
    { kind: "missed" },
    expect.objectContaining({ from: "whole", how: "blow", to: "cracked" }),
  ]);
  expect(answer.captions).toEqual([crack, gap, crack]);
  const strip = await answer.strip;
  expect(strip, JSON.stringify(results)).toMatchObject({
    madeBy: "ai",
    alt: `Made by AI. A comic strip of 3 panels. 1. ${crack} 2. ${gap} 3. ${crack}`,
    image: { type: "image", data: expect.any(String) },
  });
  expect(inputs[2]?.chain.moments).toEqual([
    { caption: crack, thing: "Chair" },
    { missed: true },
    { caption: crack, thing: "Chair" },
  ]);
  expect(JSON.stringify(inputs[2])).not.toContain(axe);
  if (!strip || !("image" in strip)) throw new Error("Missing strip");
  expect(Buffer.from(strip.image.data, "base64").includes("trainedAlgorithmicMedia")).toBe(true);
  const paid = await charge();
  expect(paid).toBeGreaterThan(initial);
  expect(await (await why(chair)).strip).toEqual(strip);
  // The same strip in a chat app: the causes in words first, then the picture for one that shows it.
  const told = await call("play_why", { token: friend, thing: chair, strip: true });
  expect(told.value).toMatchObject({ captions: [crack, gap, crack], key: expect.any(String) });
  const drawn = { token: friend, thing: chair, strip: told.value.key };
  expect((await call("play_why", drawn)).value.reason).toContain("can't show");
  const shown = await app.callTool({
    name: "play_why",
    arguments: { ...drawn, presents: "pictures" },
  });
  expect(shown.structuredContent).toMatchObject({ madeBy: "ai", alt: strip.alt });
  expect((shown.content as unknown[])[1]).toEqual(strip.image);
  expect(await charge()).toBe(paid);
  expect(inputs).toHaveLength(3);
  await play(actor, hit);
  await play(actor, { ...hit, targetId: chest });
  const long = await why(chest);
  expect(long.steps).toHaveLength(7);
  expect(long.captions).toEqual([gap, crack, broken, fall, dropped, smashed]);
  const six = await long.strip;
  expect(six, JSON.stringify(results)).toMatchObject({
    madeBy: "ai",
    alt: `Made by AI. A comic strip of 6 panels. 1. ${gap} 2. ${crack} 3. ${broken} 4. ${fall} 5. ${dropped} 6. ${smashed}`,
  });
  const failed = await why(desk);
  expect(failed.captions).toEqual([crack, gap, crack, broken, fall]);
  expect(await failed.strip).toEqual({
    reasonCode: "unavailable",
    reason: expect.stringContaining("unavailable"),
  });
  const spent = await why(chair, actor);
  expect(spent.captions).toHaveLength(4);
  expect(await spent.strip).toEqual({
    reasonCode: "depleted",
    reason: expect.stringContaining("none left for now"),
  });
  expect(await (await why(chest)).strip).toEqual(six);
  expect(inputs).toHaveLength(5);
});
