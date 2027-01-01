// test-tier: 1
// test-seconds: 40
// test-claim: A guest sees the threatened loads before striking or lighting their supports. Local witnesses see the fall and impact without a perception policy.
// test-reason: The guest confirmation and witness feed replay a shared PostgreSQL journal.
import { expect, it } from "vitest";
import { decodeVisitorCommandResult, visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("warns before a spoken strike and ignition and tells witnesses what the fire drops", async ({
  onTestFinished,
}) => {
  const glass = "beacon.glass",
    axe = "beacon.axe-01",
    hammer = "beacon.hammer",
    chair = "beacon.chair",
    desk = "beacon.desk",
    chest = "beacon.chest";
  const words = "Smash the glass with my hammer.";
  const { call, world } = await (await guestWorlds(onTestFinished))("loads", true, undefined, {
    steadyWeather: true,
    time: "play",
    decisionAndTideIntervalMs: 60000n,
    refereeScript: {
      [words]: { kind: "act", act: { kind: "destroy", toolId: hammer, targetId: glass } },
    },
    policy: ({ entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      fire: true,
      structure: [
        { id: glass, part: "post", bears: 30000 },
        { id: chair, part: "panel", restsOn: [glass], bears: 0 },
        { id: axe, part: "post", bears: 30000 },
        { id: desk, part: "post", restsOn: [axe], bears: 30000 },
        { id: chest, part: "panel", restsOn: [desk], bears: 0 },
      ],
    }),
    elementClasses: [{ material: "oak", class: "wood", status: "confirmed" }],
    facts: [
      [axe, 200, "glass"],
      [chair, 5000, "iron"],
      [chest, 2000, "iron"],
      [desk, 5000, "oak"],
      [glass, 200, "glass"],
      [hammer, 3000, "iron"],
    ].flatMap(([subject, mass, material]) => [
      { subject, fact: "mass", value: mass },
      { subject, fact: "material", value: material },
    ]),
  });
  const { token } = (await call("play_join")).value;
  const witness = (await call("play_join")).value.token;
  const away = (await call("play_join")).value.token;
  expect((await call("go", { token: away, exit: "north" })).value.outcome).toMatchObject({
    status: "committed",
  });
  const play = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  expect(await play({ kind: "carry", act: "pickup", thingId: hammer })).toMatchObject({
    status: "committed",
  });
  const scope = await guestScope(world.origin, token);
  const post = poster(world.origin);
  const context = await post(
    "/v1/runtime/visitors/state",
    { remember: false, version: 1, ...scope },
    token,
  );
  const { body, commandId } = visitorRequest(
    scope as never,
    ((await context.json()) as { command: unknown }).command,
    {
      kind: "referee",
      action: words,
    },
  );
  const response = await post("/v1/runtime/commands", body, token);
  expect(decodeVisitorCommandResult(await response.json(), commandId)).toMatchObject({
    status: "refused",
    refusal: {
      code: "confirmation-required",
      reason: "This will permanently break Glass. This will bring down Chair.",
    },
  });
  expect(await play({ kind: "light", target: hammer })).toMatchObject({ status: "committed" });
  const flame = { kind: "hold", objectId: hammer, targetId: desk };
  const warning = await play(flame);
  expect(warning).toMatchObject({
    code: "confirmation-required",
    reason: "This will set the target on fire. It can burn to ash. This will bring down Chest.",
  });
  expect(await play({ ...flame, confirm: warning.confirm })).toMatchObject({ status: "committed" });
  for (const guest of [witness, away]) await call("sleep", { token: guest, allowSkip: true });
  expect(await play({ kind: "sleep", minutes: 3 })).toMatchObject({ status: "committed" });
  const seen = (await call("scene", { token: witness })).value.perceived;
  expect(seen).toContain("Chest falls onto Axe.");
  expect(seen).toContain("Axe breaks into 2 shards and grit.");
  expect(seen).not.toContain("Chair falls.");
  const distant = (await call("scene", { token: away })).value.perceived ?? [];
  expect(distant.join(" ")).not.toMatch(/Chest falls|Axe breaks/);
});
