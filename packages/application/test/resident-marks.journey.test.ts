// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Reduced sight tells height. Marks and tracks seen on arrival, or when a dark room is lit, can explain
//   an earlier sound.
import { DEFAULT_DEED_POLICY, type ObjectId } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, reviseWorldBeliefs } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { living, PERCEPTION } from "./living-lighthouse.js";

const pilot = "beacon.pilot",
  master = "beacon.master",
  hall = "beacon.hall",
  gallery = "beacon.gallery",
  chest = "beacon.chest";

async function visit(reduced: boolean) {
  const world = await living(
    (policy) => ({
      ...policy,
      fastenings: [{ id: "lid", kind: "latch", on: { entityId: chest }, withstands: 1 }],
    }),
    [
      { subject: hall, fact: "footing", value: "soft" },
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: "visitor", fact: "height", value: "tall" },
      { subject: "beacon.pilot-kind", fact: "height", value: "short" },
    ],
    {},
    {
      ...PERCEPTION,
      deeds: DEFAULT_DEED_POLICY,
      soundExits: { [hall]: [gallery], [gallery]: [hall] },
      policy: {
        ...PERCEPTION.policy,
        access: [{ observerId: reduced ? master : pilot, effect: "reduce" }],
      },
    },
    {
      schemaVersion: 1,
      belongings: [{ objectId: chest, owner: { kind: "character", objectId: master as ObjectId } }],
    },
  );
  await world.join("ada");
  const forced = await world.act("ada", "visitor.force", { target: chest });
  expect(forced.refusal).toBeUndefined();
  const beliefs = (...steps: (typeof forced)[]) =>
    reviseWorldBeliefs(
      steps.flatMap((step) => step.append.perceptions?.perceptions ?? []),
      {
        policy: DEFAULT_BELIEF_POLICY,
        scope: { worldId: world.state().worldId, timelineId: world.state().timelineId },
        history: [],
      },
    )
      .revisions.map((one) => one.payload)
      .filter((one) => one.deed);
  const first = beliefs(forced);
  const sound = first.find((one) => one.proposition.object === pilot)?.deed?.heard;
  await world.act("ada", "visitor.move", { exit: "north" });
  const arrived = await world.act(pilot, "character.go", {
    toSpaceId: sound?.way,
    reason: "Investigate the noise.",
  });
  expect(arrived.types).toContain("character.arrived");
  return {
    seen: first.find((one) => one.proposition.object === master),
    found: beliefs(arrived),
    investigation: beliefs(forced, arrived).filter((one) => one.proposition.object === pilot),
    tracks: world.state().footprints,
  };
}

it("reads the earlier trail with the marks before leaving its own smaller prints", async () => {
  const { seen, found, tracks } = await visit(true);
  expect(tracks).toMatchObject([
    { spaceId: gallery, direction: "toward", exit: "south", size: "small" },
    { spaceId: hall, direction: "from", exit: "north", size: "small" },
  ]);
  expect(seen).toMatchObject({
    confidence: 9000,
    deed: { source: "seen", doer: { height: "tall" } },
  });
  expect(seen?.deed?.doer).not.toHaveProperty("personId");
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({
    confidence: 6000,
    proposition: { subject: seen!.proposition.subject, relation: "forced", object: pilot },
    deed: {
      source: "trace",
      thingId: chest,
      placeId: hall,
      doer: { height: "tall", confidence: 6000, source: "trace" },
    },
  });
  expect(found[0]?.deed?.doer).not.toHaveProperty("personId");
});
it("withholds the marks from reduced sight", async () => {
  const { seen, found } = await visit(false);
  expect(seen?.deed?.doer?.personId).toBe("visitor-person-1");
  expect(found).toEqual([]);
});

it.each(["visitor.ask", "visitor.order"])(
  "records the resident's size when sent on foot by %s",
  async (command) => {
    const world = await living(
      (policy) => ({
        ...policy,
        entities: policy.entities.map((one) =>
          one.id === pilot ? { ...one, manner: { heeds: ["go"] } } : one,
        ),
      }),
      [
        { subject: gallery, fact: "footing", value: "soft" },
        { subject: "beacon.pilot-kind", fact: "height", value: "short" },
        { subject: "visitor", fact: "height", value: "tall" },
      ],
    );
    await world.join("ada");
    await world.act("ada", "visitor.move", { exit: "north" });
    const sent =
      command === "visitor.order"
        ? await world.act("ada", command, {
            characterId: pilot,
            place: hall,
            task: { kind: "find", objectId: "beacon.hammer" },
            word: "return",
          })
        : await world.act("ada", command, {
            characterId: pilot,
            action: { kind: "go", exit: "south" },
          });
    expect(sent.refusal).toBeUndefined();
    if (command === "visitor.order") {
      const targetTime = world.state().orders![0]!.nextAt;
      const step = await world.act("ada", "world.advance", {
        targetTime,
        maxInputs: 64,
        maxEvents: 1024,
      });
      expect(step.types).toContain("order.moved");
    }
    expect(world.state().footprints).toMatchObject([
      { spaceId: gallery, size: "small", direction: "toward", exit: "south" },
    ]);
  },
);

it("suspects a forced door after rain without inventing a height or a face", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      fastenings: [
        { id: "door", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 1 },
      ],
    }),
    [{ subject: hall, fact: "footing", value: "soft" }],
    {},
    { ...PERCEPTION, deeds: DEFAULT_DEED_POLICY },
  );
  await world.join("ada");
  expect((await world.act("ada", "visitor.force", { target: "north" })).refusal).toBeUndefined();
  await world.act("ada", "visitor.move", { exit: "north" });
  await world.act("ada", "world.weather.set", { schemaVersion: 2, rainIntensity: 5000 });
  const arrival = await world.act("beacon.pilot", "character.go", {
    toSpaceId: hall,
    reason: "See what happened.",
  });
  const marks = arrival.append.perceptions?.perceptions?.flatMap((one) => one.deeds ?? []);
  expect(marks).toHaveLength(1);
  expect(marks?.[0]).toMatchObject({
    kind: "forced",
    confidence: 6000,
    deed: { source: "trace", placeId: hall },
  });
  expect(marks?.[0]?.deed).not.toHaveProperty("doer");
});

it.each(["lit", "carried"])(
  "shows the marks to a resident in the dark when a lamp is %s",
  async (how) => {
    const lamp = "beacon.hammer";
    const world = await living(
      (policy) => ({
        ...policy,
        spaces: policy.spaces.map((room) => (room.id === hall ? { ...room, dark: true } : room)),
        entities: policy.entities.map((one) =>
          one.id === lamp ? { ...one, light: { flame: true, heat: true } } : one,
        ),
        fastenings: [{ id: "lid", kind: "latch", on: { entityId: chest }, withstands: 1 }],
      }),
      [],
      {},
      { ...PERCEPTION, deeds: DEFAULT_DEED_POLICY },
    );
    await world.join("ada");
    await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: lamp } });
    const light = { action: { kind: "light", target: lamp } };
    expect((await world.act("ada", "visitor.force", { target: chest })).refusal).toBeUndefined();
    let shown = await world.act("ada", "visitor.sense", light);
    if (how === "carried") {
      await world.act("ada", "visitor.move", { exit: "north" });
      shown = await world.act("ada", "visitor.move", { exit: "south" });
    }
    const found = shown.append.perceptions?.perceptions?.filter((one) => one.deeds) ?? [];
    expect(found.map(({ draft, deeds }) => [draft.actorId, deeds])).toMatchObject([
      [master, [{ kind: "forced", confidence: 6000, deed: { source: "trace", thingId: chest } }]],
    ]);
  },
);

it("joins a distant sound to the force marks on arrival without inventing a face", async () => {
  const { investigation } = await visit(true);
  const heard = { at: gallery, distance: 1, way: hall };
  expect(investigation).toMatchObject([
    { confidence: 9000, proposition: { relation: "forced" }, deed: { source: "heard", heard } },
    {
      confidence: 9000,
      proposition: { relation: "forced" },
      deed: {
        source: "heard",
        heard,
        thingId: chest,
        placeId: hall,
        details: {
          thingId: { source: "trace", confidence: 6000 },
          placeId: { source: "trace", confidence: 6000 },
        },
        doer: { source: "trace", height: "tall", confidence: 6000 },
      },
    },
  ]);
  const [sound, inspection] = investigation;
  expect(inspection!.beliefId).toBe(sound!.beliefId);
  expect(sound!.deed).not.toHaveProperty("thingId");
  expect(sound!.deed).not.toHaveProperty("doer");
  expect(inspection!.deed?.doer).not.toHaveProperty("personId");
});

it("records the usable passage at both ends when a resident cannot climb or meet an item requirement", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      spaces: policy.spaces.map((room) =>
        room.id === gallery
          ? {
              ...room,
              exits: [
                { name: "ladder", to: hall, way: { climb: true } },
                {
                  name: "workshop",
                  to: hall,
                  requires: {
                    entityId: "beacon.hammer",
                    state: "held",
                    reason: "Bring the hammer.",
                  },
                },
                ...room.exits.map((exit) =>
                  exit.name === "south" ? { ...exit, reverse: "north" } : exit,
                ),
              ],
            }
          : room,
      ),
    }),
    [
      { subject: "beacon.pilot-kind", fact: "hands", value: 0 },
      { subject: gallery, fact: "footing", value: "soft" },
      { subject: hall, fact: "footing", value: "soft" },
    ],
  );
  const walk = await world.act(pilot, "character.go", {
    toSpaceId: hall,
    reason: "Visit the hall.",
  });
  expect(walk.types).toContain("character.arrived");
  expect(world.state().footprints).toMatchObject([
    { spaceId: gallery, direction: "toward", exit: "south" },
    { spaceId: hall, direction: "from", exit: "north" },
  ]);
});
