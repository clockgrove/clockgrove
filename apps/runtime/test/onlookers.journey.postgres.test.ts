// test-tier: 1
// test-seconds: 38
// test-claim: Each visitor learns only the action, consequences and people they perceived.
// test-reason: Independent player reads and discoveries cross the served tools and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

const hammer = "beacon.hammer",
  desk = "beacon.desk",
  chest = "beacon.chest",
  axe = "beacon.axe-01";
const name = (id: string) => "Guest " + id.slice(14, 20);

it("shows work and its results, leaving listeners only the sound and direction", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("work", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, toolUses: ["strike", "pry"] } : item,
      ),
      fastenings: [
        {
          id: "door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: hammer,
          withstands: 60,
        },
      ],
    }),
    facts: [
      { subject: axe, fact: "mass", value: 500 },
      { subject: axe, fact: "material", value: "wood" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ],
  });
  const actor = (await call("play_start")).value;
  const join = async () => (await call("play_join", { invitation: actor.invitation })).value.token;
  const witness = await join(),
    away = await join(),
    far = await join(),
    who = name(actor.personaId);
  const play = async (action: object, token = actor.token) => {
    let { value } = await call("play_act", { token, action });
    if (value.outcome?.confirm)
      value = (
        await call("play_act", { token, action: { ...action, confirm: value.outcome.confirm } })
      ).value;
    expect(value.outcome, JSON.stringify([action, value.outcome])).toMatchObject({
      status: "committed",
    });
    return value.perceived;
  };
  const look = async (token: string) => (await call("play_look", { token })).value.perceived;
  await play({ kind: "carry", act: "pickup", thingId: axe });
  await play({ kind: "hit", toolId: axe, targetId: desk });
  expect(await look(witness)).toContain(`${who} strikes Desk with Axe. It shows no new damage.`);
  await play({ kind: "carry", act: "drop", thingId: axe });
  await play({ kind: "carry", act: "pickup", thingId: hammer });
  await play({ kind: "unfasten", target: "north" });
  await play({ kind: "go", exit: "north" }, away);
  await play({ kind: "go", exit: "north" }, far);
  await play({ kind: "go", exit: "up" }, far);
  await play({ kind: "fasten", target: "north" });
  await play({ kind: "force", target: "north" });
  await play({ kind: "force", target: "north", toolId: hammer });
  const tools = { toolId: hammer, targetId: desk };
  const hit = { kind: "hit", ...tools };
  expect(await play(hit)).toContain(`${who} strikes Desk with Hammer. Desk cracks.`);
  await play({ kind: "mend", ...tools, materialId: axe });
  await play(hit);
  const broken = await play(hit);
  expect(broken, JSON.stringify(broken)).toContain("Desk breaks into 2 boards and splinters.");
  await play({ kind: "brace", objectId: hammer, exit: "north" });
  expect(await look(witness)).toEqual(
    expect.arrayContaining([
      `${who} unfastens the way north with Hammer.`,
      `${who} fastens the way north with Hammer.`,
      `${who} tries to force the way north, but it holds.`,
      `${who} forces open the way north with Hammer.`,
      `${who} strikes Desk with Hammer. Desk cracks.`,
      `${who} mends Desk with Hammer, using up Axe.`,
      "Desk breaks into 2 boards and splinters.",
      `${who} braces the way north with Hammer.`,
    ]),
  );
  expect(await look(far)).toContain("You hear a distant crash from the way “down”.");
  const distant = await look(away);
  expect(distant).toContain("You hear a nearby crash from the way “south”.");
  expect(distant).toContain("You hear a sharp blow from the way “south”.");
  expect(JSON.stringify(distant)).not.toMatch(/Hammer|Desk|Axe/);
});

it("remembers what spilled in sight and names the presenter", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("spill", true, undefined, {
    policy: ({ entities }) => ({
      entities: entities.map((item) =>
        item.id === axe
          ? { ...item, discoverBy: "touch" }
          : item.id === desk
            ? { ...item, media: { kind: "photograph", description: "A gull." } }
            : item.id === chest
              ? { ...item, media: { kind: "recording", transcript: "Fog." } }
              : item,
      ),
    }),
    facts: [
      { subject: axe, fact: "mass", value: 100 },
      { subject: chest, fact: "mass", value: 100 },
      { subject: chest, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 5000 },
      { subject: hammer, fact: "material", value: "iron" },
    ],
  });
  const { call } = world;
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join(),
    c = await join(),
    who = name(a.personaId);
  const look = async (token: string) => (await call("shared_look", { token })).value;
  const act = async (action: object) => {
    const { value } = await call("play_act", { token: a.token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome])).toMatchObject({
      status: "committed",
    });
  };
  await call("shared_go", { token: c.token, exit: "north" });
  for (const target of [chest, desk]) await call("shared_play", { token: a.token, target });
  await act({ kind: "touch" });
  await act({ kind: "carry", act: "pickup", thingId: "visitor-object-9" });
  await act({ kind: "put", objectId: "visitor-object-9", containerId: chest });
  const seen = (await look(b.token)).perceived;
  expect(seen).toEqual(
    expect.arrayContaining([
      `${who} plays a recording: Fog.`,
      `${who} shows a photograph: A gull.`,
      `${who} puts something in Chest.`,
    ]),
  );
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "use", use: "strike", toolId: hammer, targetId: desk });
  const marked = (await look(b.token)).perceived;
  expect(marked, JSON.stringify(marked)).toContain(
    `${who} strikes Desk with Hammer. It bears a mark.`,
  );
  // Both the earlier contents and the load that breaks the chest come into view.
  const put = { kind: "put", objectId: hammer, containerId: chest };
  const warned = (await call("play_act", { token: a.token, action: put })).value.outcome;
  expect(warned).toMatchObject({
    code: "confirmation-required",
    reason: "This will permanently break Chest.",
  });
  await act({ ...put, confirm: warned.confirm });
  const spill = (await look(b.token)).perceived;
  expect(spill, JSON.stringify(spill)).toContain(
    "Chest breaks into 2 boards and splinters. Axe comes out. Hammer comes out.",
  );
  await call("shared_go", { token: c.token, exit: "south" });
  // It lies in the open now, so whoever comes later sees it too.
  for (const { token } of [b, c])
    expect(JSON.stringify((await look(token)).things)).toContain("visitor-object-9");
  await journalOf(world).replays();
});

it("names who says whose a thing is, releases a load or leaves", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("down", true, undefined, {
    policy: ({ mobility }) => ({
      carrying: true,
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((k) =>
          k.id === "beacon.chest-kind" ? { ...k, mobility: "world" } : k,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join(),
    c = await join();
  const look = async () => (await call("shared_look", { token: c.token })).value.perceived;
  const lift = async () => {
    await call("shared_commons", {
      token: a.token,
      kind: "lift",
      objectId: chest,
      personId: b.personaId,
    });
    await call("shared_commons", {
      token: b.token,
      kind: "accept",
      help: "lift",
      objectId: chest,
      personId: a.personaId,
    });
  };
  // Whose a thing is and whom its owner lets use it: the one named is told, and whoever is there.
  const own = async (kind: string, to?: string) => {
    const { value } = await call("shared_commons", {
      token: a.token,
      kind,
      objectId: hammer,
      ...(to && { to }),
    });
    expect(value.outcome, JSON.stringify(value.outcome)).toMatchObject({ status: "committed" });
  };
  await own("own-claim");
  await own("own-allow", b.personaId);
  await own("own-disallow", b.personaId);
  await own("own-release");
  const told = (await call("shared_look", { token: b.token })).value.perceived;
  const [ada, bo] = [a, b].map(({ personaId }) => name(personaId));
  for (const [perceived, to] of [
    [told, "you"],
    [await look(), bo],
  ])
    expect(perceived).toEqual(
      expect.arrayContaining([
        `${ada} claims Hammer.`,
        `${ada} lets ${to} use Hammer.`,
        `${ada} no longer lets ${to} use Hammer.`,
        `${ada} gives up Hammer.`,
      ]),
    );
  await lift();
  await call("shared_commons", { token: b.token, kind: "let-go" });
  expect(await look()).toContain(
    `${name(b.personaId)} lets go of Chest, and ${name(a.personaId)} and ${name(b.personaId)} set it down.`,
  );
  await lift();
  await call("shared_leave", { token: a.token });
  expect(await look()).toContain(`${name(a.personaId)} leaves, and Chest is set down.`);
});
