// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: The private chair and gallery recordings play through live visitor commands.
//   The journal reproduces every step, including the warning, falling supports and witnesses.
import type { ObjectId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  buildingSource,
  chairInputs,
  chairSource,
  collapseInputs,
} from "../../simulator/test/damage-inputs.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { living } from "./living-lighthouse.js";

it("plays the chair witness inputs, then makes the pieces available to mend a desk", async () => {
  const world = await living(await chairSource({ maximumPlayers: 2 }));
  await world.join("ada");
  await world.join("bo");
  for (const action of chairInputs) {
    const result =
      action.kind === "pickup"
        ? await world.play(["ada", action])
        : await world.act("ada", "visitor.use", { action });
    expect(result.refusal).toBeUndefined();
  }
  expect(world.thing("beacon.chair")?.damage?.step).toBe("cracked");
  const seen = await world.act("bo", "visitor.examine", { target: "beacon.chair" });
  expect(seen).toMatchObject({
    examined: {
      facts: expect.arrayContaining([
        expect.objectContaining({ fact: "condition", value: "cracked" }),
      ]),
    },
  });
  const warning = await world.act("ada", "visitor.use", { action: chairInputs[1] });
  expect(warning.code).toBe("confirmation-required");
  const broke = await world.act("ada", "visitor.use", {
    action: chairInputs[1],
    confirmCommandId: warning.commandId,
  });
  expect(broke.refusal).toBeUndefined();
  expect(world.thing("beacon.chair")).toBeUndefined();
  expect(world.thing("beacon.chair.piece-1")?.physics?.mass).toBe(2400);
  expect(broke.perceived.some(([, type]) => type === "visitor.use")).toBe(true);
  const mend = {
    kind: "mend",
    toolId: "beacon.hammer",
    targetId: "beacon.desk",
    materialId: "beacon.chair.piece-1",
  };
  const spend = await world.act("ada", "visitor.use", { action: mend });
  expect(spend.code).toBe("confirmation-required");
  expect(
    (await world.act("ada", "visitor.use", { action: mend, confirmCommandId: spend.commandId }))
      .refusal,
  ).toBeUndefined();
  expect(world.thing(mend.targetId)?.damage).toMatchObject({ mended: true, mass: 32400 });
  expect(world.thing(mend.materialId)).toBeUndefined();
  const glass = "beacon.glass";
  for (const kind of ["pickup", "drop"]) {
    const action = { kind, objectId: glass };
    let moved = await world.act("ada", "visitor.mobility", { action });
    if (kind === "drop") {
      expect(moved.code).toBe("confirmation-required");
      expect(moved.events).toEqual([]);
      expect(world.thing(glass)).toBeDefined();
      moved = await world.act("ada", "visitor.mobility", {
        action,
        confirmCommandId: moved.commandId,
      });
    }
    expect(moved.refusal).toBeUndefined();
    expect(moved.events.find((event) => event.type === "visitor.mobility")?.payload).toMatchObject({
      kind,
      witnesses: ["beacon.master"],
    });
  }
  expect(world.thing(glass)).toBeUndefined();
  expect(
    ["piece-1", "piece-2", "heap"].map(
      (part) => world.thing(`beacon.glass.${part}`)?.physics?.mass,
    ),
  ).toEqual([80, 80, 40]);
  const board = "beacon.chair.piece-2";
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: board } }))
      .refusal,
  ).toBeUndefined();
  expect(world.thing(board)?.heldBy).toMatchObject({ personaId: "visitor-person-1" });
});

it("uncovers whoever a broken shelter covered, dry until then, to choose again", async () => {
  const world = await living(await chairSource({}));
  await world.join("ada");
  await world.play(["ada", chairInputs[0]]);
  await world.act("ada", "visitor.use", { action: chairInputs[1] });
  const objectId = "beacon.chair" as ObjectId;
  const { pose } = world.thing(objectId)!;
  world.set((state) => ({
    ...state,
    weather: { rainIntensity: 10_000 },
    entities: state.entities.map((thing) =>
      thing.objectId === objectId
        ? { ...thing, shelter: { rainProtection: 10_000 } }
        : thing.objectId === "beacon.master"
          ? {
              ...thing,
              pose,
              locationId: objectId,
              actor: {
                ...thing.actor!,
                meters: thing.actor!.meters.map((m) =>
                  m.name === "wetness" ? { ...m, value: 0 } : m,
                ),
              },
            }
          : thing,
    ),
  }));
  world.later(60_000n);
  const warning = await world.act("ada", "visitor.use", { action: chairInputs[1] });
  expect(warning.code).toBe("confirmation-required");
  const broke = await world.act("ada", "visitor.use", {
    action: chairInputs[1],
    confirmCommandId: warning.commandId,
  });
  expect(broke.refusal).toBeUndefined();
  expect(broke.told.map(({ type }) => type)).toContain("needs.changed");
  const master = world.thing("beacon.master")!;
  expect([
    master.locationId,
    master.actor?.meters.find((m) => m.name === "wetness")?.value,
  ]).toEqual([undefined, 0]);
  expect(master.actor?.integratedAt).toBe(world.now());
});

it("plays the p3 recording through the warning and the gallery collapse", async () => {
  const source = await buildingSource();
  const world = await living(source);
  await world.join("ana");
  await world.join("bo");
  const [pickup, first, second, third] = collapseInputs;
  expect((await world.play(["ana", pickup])).refusal).toBeUndefined();
  expect((await world.act("ana", "visitor.use", { action: first })).refusal).toBeUndefined();
  const warning = await world.act("ana", "visitor.use", { action: second });
  expect(warning.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will permanently break post p3. This will bring down beam b, beam a.",
  });
  expect(world.thing("beacon.p3")?.damage?.step).toBe("cracked");
  const fell = await world.act("ana", "visitor.use", {
    action: third,
    confirmCommandId: warning.commandId,
  });
  expect(fell.refusal).toBeUndefined();
  const cause = fell.events[0]!.eventId;
  expect(world.thing("beacon.p3")).toBeUndefined();
  expect(world.thing("beacon.g")?.spaceId).toBe("beacon.gallery");
  const falls = fell.events.flatMap(({ payload }) => {
    const { notice } = payload as {
      notice?: { change: { how: string; objectId: string; cause: string } };
    };
    if (notice?.change.how !== "collapse") return [];
    expect(notice.change.cause).toBe(cause);
    const id = notice.change.objectId;
    expect(world.thing(id)).toMatchObject({ spaceId: "beacon.hall", damage: { fallen: cause } });
    return id.slice("beacon.".length);
  });
  expect(falls).toEqual([
    "b",
    "a",
    "f",
    "q1",
    "q2",
    "w1",
    "w2",
    "w3",
    "w4",
    "w5",
    "w6",
    "d",
    "c",
    "t",
    "x1",
    "x2",
    "x3",
    "x4",
    "xd",
  ]);
});

it("settles a support removed by an ordinary pickup", async () => {
  const world = await living(
    await chairSource({
      structure: [
        { id: "beacon.chair", part: "post", bears: 30000 },
        { id: "beacon.desk", part: "panel", restsOn: ["beacon.chair"], bears: 0 },
      ],
    }),
  );
  await world.join("ada");
  const action = { kind: "pickup", objectId: "beacon.chair" };
  const warn = await world.act("ada", "visitor.mobility", { action });
  expect(warn.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will bring down Desk.",
  });
  expect(warn.events).toEqual([]);
  const lifted = await world.act("ada", "visitor.mobility", {
    action,
    confirmCommandId: warn.commandId,
  });
  expect(lifted.refusal).toBeUndefined();
  expect(world.thing("beacon.desk")?.damage?.fallen).toBe(lifted.events[0]!.eventId);
  expect(lifted.perceived.some(([, type]) => type === "visitor.use")).toBe(true);
});

it.each(["lift", "standing lift", "ask", "strike"])(
  "settles a lost support in the initiating %s",
  async (kind) => {
    const lifting = kind === "lift" || kind === "standing lift";
    const objectId = kind === "strike" ? "beacon.glass" : "beacon.chair";
    // The desk falls onto what stood under its post, where a character shelters.
    const larder = "beacon.chest" as ObjectId;
    const world = await living(
      await chairSource(
        {
          maximumPlayers: 2,
          structure: [
            { id: larder, part: "post", bears: 100000 },
            { id: objectId, part: "post", restsOn: [larder], bears: 30000 },
            { id: "beacon.desk", part: "panel", restsOn: [objectId], bears: 0 },
          ],
        },
        [],
        (item) => (item.id === "beacon.master" ? { ...item, manner: { heeds: ["take"] } } : item),
        lifting,
      ),
    );
    await world.join("ada");
    await world.join("bo");
    const { pose } = world.thing(larder)!;
    world.set((state) => ({
      ...state,
      weather: { rainIntensity: 10_000 },
      entities: state.entities.map((thing) =>
        thing.objectId === larder
          ? { ...thing, shelter: { rainProtection: 10_000 } }
          : thing.objectId === "beacon.master"
            ? {
                ...thing,
                pose,
                locationId: larder,
                actor: {
                  ...thing.actor!,
                  meters: thing.actor!.meters.map((m) =>
                    m.name === "wetness" ? { ...m, value: 0 } : m,
                  ),
                },
              }
            : thing,
      ),
    }));
    world.later(60_000n);
    world.dwell(larder, "beacon.master");
    const ask = (confirmation: object = {}) =>
      world.act("ada", "visitor.commons", {
        ...confirmation,
        action: { kind: "lift", objectId, personId: "visitor-person-2" },
      });
    if (kind === "standing lift")
      expect(
        (
          await world.act("bo", "visitor.stand", {
            instruction: { kind: "lift", personaId: "visitor-person-1", objectId },
          })
        ).types,
      ).toEqual(["visitor.standing"]);
    if (kind === "lift") expect((await ask()).refusal).toBeUndefined();
    const attempt = (confirmation: object = {}) =>
      kind === "standing lift"
        ? ask(confirmation)
        : kind === "lift"
          ? world.act("bo", "visitor.commons", {
              ...confirmation,
              action: { kind: "accept", objectId, personId: "visitor-person-1", help: "lift" },
            })
          : kind === "ask"
            ? world.act("ada", "visitor.ask", {
                ...confirmation,
                characterId: "beacon.master",
                action: { kind: "take", objectId },
              })
            : world.act("ada", "visitor.use", {
                ...confirmation,
                toolId: "beacon.hammer",
                targetId: objectId,
                use: "strike",
              });
    const warning = await attempt();
    expect(warning.refusal).toMatchObject({
      code: "confirmation-required",
      reason:
        kind === "strike"
          ? "This will permanently break Glass. This will bring down Desk."
          : "This will bring down Desk.",
    });
    expect(warning.events).toEqual([]);
    const result = await attempt({ confirmCommandId: warning.commandId });
    expect(result.refusal).toBeUndefined();
    const cause = result.events.find(
      (event) =>
        event.type ===
        (lifting ? "lift.raised" : kind === "ask" ? "visitor.mobility" : "visitor.use"),
    )!.eventId;
    expect(world.thing("beacon.desk")?.damage?.fallen).toBe(cause);
    // What broke under it waits for nothing more, and whoever it covered was dry until then.
    expect(world.thing(larder)).toBeUndefined();
    expect(world.dwellers()).toEqual(["beacon.master"]);
    const master = world.thing("beacon.master")!;
    expect([
      master.locationId,
      master.actor?.meters.find((m) => m.name === "wetness")?.value,
    ]).toEqual([undefined, 0]);
    expect(master.actor?.integratedAt).toBe(world.now());
    expect((await world.act("ada", "visitor.examine", { target: "beacon.desk" })).code).not.toBe(
      "invalid-input",
    );
    const notice = result.events.findLast((event) => event.type === "visitor.use");
    expect(notice?.causationId).toBe(cause);
    if (kind === "standing lift")
      expect(notice).toMatchObject({
        principalId: "visitor-person-2-player",
        attribution: { personaId: "visitor-person-2", effectiveActorId: "visitor-person-2" },
      });
    expect(result.perceived.some(([, type]) => type === "visitor.use")).toBe(true);
  },
);

async function atGalleryDoor() {
  const objectId = "beacon.hammer";
  const world = await living(
    await chairSource({
      maximumPlayers: 2,
      structure: [
        { id: "beacon.chair", part: "post", bears: 30000 },
        { id: objectId, part: "panel", restsOn: ["beacon.chair"], bears: 0 },
      ],
    }),
  );
  await world.join("ada");
  await world.join("bo");
  await world.play(["ada", chairInputs[0]]);
  await world.act("ada", "visitor.move", { exit: "north" });
  const brace = () => world.act("ada", "visitor.brace", { objectId, exit: "south" });
  const lift = () =>
    world.act("bo", "visitor.mobility", {
      action: { kind: "pickup", objectId: "beacon.chair" },
    });
  return { world, objectId, brace, lift };
}

it("keeps a brace over a distant support until the support is removed", async () => {
  const { world, objectId, brace: set, lift } = await atGalleryDoor();
  const brace = await set();
  expect(brace.refusal).toBeUndefined();
  expect(world.thing(objectId)?.spaceId).toBe("beacon.gallery");
  expect(world.state().fastenings?.braces).toEqual([
    { objectId, spaceId: "beacon.gallery", exit: "south" },
  ]);
  const lifted = await lift();
  expect(lifted.refusal).toBeUndefined();
  expect(world.thing(objectId)?.spaceId).toBe("beacon.hall");
  expect(world.state().fastenings?.braces).toEqual([]);
});

it("leaves both ways open when the hammer falls during bracing", async () => {
  const { world, objectId, brace, lift } = await atGalleryDoor();
  expect((await lift()).refusal).toBeUndefined();
  const result = await brace();
  expect(result.refusal).toBeUndefined();
  expect(result.events[0]!.payload).not.toHaveProperty("bracedAt");
  expect(result.events[1]!.payload).toMatchObject({
    notice: { change: { objectId, to: "fallen", cause: result.events[0]!.eventId } },
  });
  expect(result).toMatchObject({ fallen: true });
  expect(result).not.toHaveProperty("fastening");
  expect(world.thing(objectId)?.spaceId).toBe("beacon.hall");
  expect(world.state().fastenings?.braces ?? []).toEqual([]);
  expect((await world.act("ada", "visitor.move", { exit: "south" })).refusal).toBeUndefined();
  // The post itself cannot cross a room boundary.
  await world.act("bo", "visitor.mobility", { action: { kind: "drop", objectId: "beacon.chair" } });
  expect((await world.act("bo", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
});

it("refuses to spend a nailed chair on a repair", async () => {
  const materialId = "beacon.chair";
  const source = await editVisitorPolicy(await chairSource({}), (policy) => ({
    ...policy,
    fastenings: [
      {
        id: "nails",
        kind: "nail",
        on: { entityId: materialId },
        to: "beacon.chest",
        withstands: 30,
      },
    ],
  }));
  const world = await living(source);
  await world.join("ada");
  await world.play(["ada", chairInputs[0]]);
  const repaired = await world.act("ada", "visitor.use", {
    action: { kind: "mend", toolId: "beacon.hammer", targetId: "beacon.desk", materialId },
  });
  expect(repaired.code).toBe("fastened");
  expect(world.thing(materialId)).toBeDefined();
});
