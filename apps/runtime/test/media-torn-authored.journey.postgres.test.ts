// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Whoever holds a hidden photograph of the author's tears it up only as the pack's conditions allow;
//  the tear is recorded as what broke it, its answer never names the pack's id, and no earlier view is told again.
// Issue 1932. Real dev:world: PostgreSQL, workerd, HTTP and /mcp.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, journalOf, poster } from "./guest-shared-world.js";

// biome-ignore lint/suspicious/noExplicitAny: answers are read by the shape each assertion expects.
type Body = Record<string, any>;

const SKETCH = "A whale, drawn in tar.";
const SECRET = "beacon.hammer";
const REASON = "It will only tear in the dark.";

it("tears up a hidden picture of the author's by the pack's own rules, and tells no earlier view of it", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const world = await start("hidden", true, undefined, {
    policy: (policy) => ({
      stateConditions: [{ entityId: SECRET, state: "broken", dark: true, reason: REASON }],
      spaces: policy.spaces.map((space) =>
        space.id === "beacon.gallery" ? { ...space, dark: true } : space,
      ),
      entities: policy.entities.map((item) =>
        item.id === SECRET
          ? {
              ...item,
              discoverBy: "touch",
              targetUses: ["strike"],
              visitorUses: ["strike"],
              media: { kind: "photograph", description: SKETCH },
            }
          : item.id === "beacon.chair"
            ? { ...item, toolUses: ["strike"] }
            : item,
      ),
    }),
  });
  const { call } = world;
  const { events, replays } = journalOf(world);
  const { token } = (await call("play_join")).value;
  const scope = await guestScope(world.world.origin, token);
  const post = poster(world.world.origin);
  /** The guest's own command over HTTP, its id and its whole answer. */
  const send = async (kind: string, payload: Body) => {
    const context = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      token,
    );
    const act = { kind, ...payload } as never;
    const { body } = visitorRequest(
      scope as never,
      ((await context.json()) as { command: unknown }).command,
      act,
    );
    const response = await post("/v1/runtime/commands", body, token);
    const answer = decodeCanonicalNode(await response.json()) as Body;
    const { commandId } = decodeCanonicalNode(body.command) as Body;
    return {
      status: response.status,
      id: commandId,
      answer,
      text: JSON.stringify(encodeCanonicalNode(answer)),
    };
  };
  const found = await send("sense", { action: { kind: "touch" } });
  const target = found.answer.value.found[0].id;
  expect(target).toMatch(/^visitor-object-\d+$/u);

  // A light blow marks it first: that is what its mark is put down to, until it is torn.
  const strike = { toolId: "beacon.chair", targetId: target, use: "strike" };
  expect((await call("use", { token, ...strike })).value.outcome.status).toBe("committed");
  const taken = await call("carry", { token, act: "pickup", thingId: target });
  expect(taken.value.outcome.status).toBe("committed");
  const view = { token, target, key: "view-1" };
  const viewed = (await call("play", view)).value;
  expect([viewed.media.words, viewed.perceived.join()]).toEqual([
    SKETCH,
    expect.stringContaining(SKETCH),
  ]);
  const open = async () =>
    (await call("play_why", { token, eventIds: [viewed.outcome.eventId] })).value.events;
  expect(await open()).toMatchObject([{ text: expect.stringContaining(SKETCH) }]);
  // While it is whole, the same key answers as the first call did.
  expect((await call("play", view)).value).toEqual(viewed);

  // In the light the author's condition refuses the tear, before any warning; in the dark it is warned of.
  const lit = await send("tear", { target });
  expect(lit.answer.value).toMatchObject({
    status: "refused",
    refusal: { code: "state-condition", reason: REASON },
  });
  expect((await call("go", { token, exit: "north" })).value.outcome.status).toBe("committed");
  const warned = await send("tear", { target });
  expect(warned.answer.value.refusal.code).toBe("confirmation-required");
  // Back in the light, its yes is refused too.
  await call("go", { token, exit: "south" });
  const early = await send("tear", { target, confirmCommandId: warned.id });
  expect(early.answer.value.refusal.code).toBe("state-condition");
  await call("go", { token, exit: "north" });
  const again = await send("tear", { target });
  const torn = await send("tear", { target, confirmCommandId: again.id });
  expect(torn.status, torn.text).toBe(200);
  const [event] = torn.answer.events;
  expect(event).toMatchObject({ type: "visitor.use", payload: { use: "tear", targetId: target } });
  for (const { text } of [lit, warned, early, again, torn]) expect(text).not.toContain(SECRET);

  // The journal has the thing itself, still marked, and the tear as the cause of its break.
  const uses = (await events()).filter(({ type }) => type === "visitor.use");
  expect(uses.map(({ payload }) => payload)).toMatchObject([
    { targetId: SECRET, use: "strike", condition: { mark: 2 } },
    {
      targetId: SECRET,
      use: "tear",
      condition: { mark: 2, broken: true, damageEventId: event.eventId },
    },
  ]);

  // The view before the tear can't be opened, read by its event or had again by its key.
  const opened = { version: 1, ...scope, event: viewed.outcome.eventId };
  expect((await post("/v1/runtime/media/open", opened, token)).status).toBe(404);
  expect(await open()).toEqual([]);
  const repeat = await call("play", view);
  expect(repeat.value.outcome).toEqual(viewed.outcome);
  expect(repeat.text).not.toContain(SKETCH);
  await replays();
});
