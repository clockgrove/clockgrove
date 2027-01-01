// test-tier: 1
// test-seconds: 35
// test-claim: Two players meet the same fastening, hear both pushes and spend their time in living worlds.
// test-reason: The same pack and inputs cross the running town and an invited world's command and journal boundaries.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  decodeVisitorCommandResult,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
import { massSum } from "../../../packages/simulator/test/fixtures/fastenings-playtest.js";
import { guestScope, guestWorlds, journalOf, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("holds against the recorded mass sum and gives to a pry in town and private play", async ({
  onTestFinished,
}) => {
  const running = await (await guestWorlds(onTestFinished))("fastenings", true, undefined, {
    time: "play",
    facts: [
      { subject: "beacon.chair", fact: "mass", value: 24900 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
      { subject: "beacon.hammer", fact: "mass", value: 25100 },
    ],
    policy: (policy) => ({
      actLengths: { pickup: 0, brace: 0, unfasten: 0, fasten: 0 },
      entities: policy.entities.map((item) =>
        item.id === "beacon.master"
          ? { ...item, manner: { heeds: ["go"] } }
          : item.id === "beacon.axe-01"
            ? { ...item, toolUses: ["pry"] }
            : item.id === "beacon.desk"
              ? { ...item, targetUses: ["open"], visitorUses: ["open"] }
              : item.id === "beacon.hammer"
                ? { ...item, toolUses: ["open"] }
                : item,
      ),
      fastenings: [
        { id: "catch", kind: "latch", on: { entityId: "beacon.hammer" }, withstands: 10 },
        {
          id: "beacon.blue-door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: "beacon.hammer",
          withstands: 60,
          fastened: false,
        },
        {
          id: "lid",
          kind: "lock",
          on: { entityId: "beacon.chest" },
          keyId: "beacon.hammer",
          withstands: 30,
        },
      ],
    }),
  });
  const { world, call, fixture } = running;
  const post = poster(world.origin);
  const player = async ({ token }: { token: string }) => {
    const scope = await guestScope(world.origin, token);
    return async (action: VisitorAction) => {
      const context = await post(
        "/v1/runtime/visitors/state",
        { remember: false, version: 1, ...scope },
        token,
      );
      const { body, commandId } = visitorRequest(
        scope as never,
        ((await context.json()) as { command: unknown }).command,
        action,
      );
      const response = await post("/v1/runtime/commands", body, token);
      const result = await response.json();
      const decoded = decodeVisitorCommandResult(result, commandId);
      if (action.kind === "bar" && decoded.status === "committed") {
        const { events } = decodeCanonicalNode(result) as {
          events: { type: string; payload: unknown }[];
        };
        if (action.targetId === "beacon.desk")
          expect(events.find((e) => e.type === "visitor.mobility")?.payload).toEqual({
            kind: "drop",
          });
        else
          expect(events.find((e) => e.type === "visitor.fastening")?.payload).toEqual({
            outcome: "barred",
          });
      }
      if (action.kind === "force" && decoded.status === "committed") {
        const { events } = decodeCanonicalNode(result) as {
          events: { type: string; payload: unknown }[];
        };
        expect(events.find((e) => e.type === "visitor.fastening")?.payload).toEqual({
          outcome: decoded.fastening,
        });
      }
      return decoded;
    };
  };
  const play = async (first: { token: string }, second: { token: string }, timed = false) => {
    const ada = await player(first),
      bo = await player(second);
    const { worldId } = await guestScope(world.origin, first.token);
    const time = async () =>
      Number(
        await truthOf(fixture! as never)(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`,
        ),
      );
    const push = async (action: VisitorAction, outcome: string) => {
      const before = timed ? await time() : 0;
      expect(await bo(action)).toMatchObject({ status: "committed", fastening: outcome });
      if (timed) expect((await time()) - before).toBe(60000);
    };
    for (const [who, action] of massSum) {
      if (action.kind === "force") await push(action, "held");
      else
        expect(
          await { ada, bo }[who](action.kind === "pickup" ? { kind: "mobility", action } : action),
        ).toMatchObject({ status: "committed" });
    }
    if (!timed) {
      const { items } = (await call("wait", { token: first.token })).value;
      expect(items).toContainEqual(
        expect.objectContaining({
          category: "sound",
          text: "You hear a nearby crash from the way “north”.",
        }),
      );
    }
    expect(await bo({ kind: "move", exit: "south" })).toMatchObject({
      status: "refused",
      refusal: { code: "fastened" },
    });
    const ask = {
      kind: "ask",
      characterId: "beacon.master",
      action: { kind: "go", exit: "north" },
    } as const;
    if (!timed)
      expect(await ada(ask)).toMatchObject({ status: "refused", refusal: { code: "fastened" } });
    expect(
      await ada({ kind: "mobility", action: { kind: "pickup", objectId: "beacon.hammer" } }),
    ).toMatchObject({ status: "committed" });
    const put = {
      kind: "mobility",
      action: { kind: "placeInContainer", objectId: "beacon.hammer", containerId: "beacon.chest" },
    } as const;
    if (!timed)
      expect(await ada(put as never)).toMatchObject({
        status: "refused",
        refusal: { code: "inaccessible" },
      });
    expect(await ada({ kind: "unfasten", target: "beacon.chest" })).toMatchObject({
      fastening: "open",
    });
    expect(await ada({ kind: "fasten", target: "north" })).toMatchObject({ fastening: "fastened" });
    expect(await bo({ kind: "unfasten", target: "south" })).toMatchObject({ status: "refused" });
    expect(await ada({ kind: "unfasten", target: "north" })).toMatchObject({ fastening: "open" });
    await push({ kind: "force", target: "south" }, "forced");
    expect(await bo({ kind: "move", exit: "south" })).toMatchObject({ status: "committed" });
    if (!timed)
      expect(await ada(ask)).toMatchObject({ status: "committed", answer: { outcome: "later" } });
    expect(await ada({ kind: "fasten", target: "north" })).toMatchObject({ fastening: "fastened" });
    expect(
      await bo({ kind: "mobility", action: { kind: "pickup", objectId: "beacon.axe-01" } }),
    ).toMatchObject({ status: "committed" });
    await push({ kind: "force", target: "north", toolId: "beacon.axe-01" }, "forced");
    if (timed) return;
    expect(await ada(put as never)).toMatchObject({ status: "committed" });
    expect(
      await ada({
        kind: "mobility",
        action: { ...put.action, kind: "removeFromContainer" },
      } as never),
    ).toMatchObject({ status: "committed" });
    const bar = { kind: "bar", objectId: "beacon.chair", targetId: "beacon.chest" } as const;
    expect(await ada({ ...bar, objectId: "beacon.hammer" })).toMatchObject({ status: "refused" });
    expect(await ada(bar)).toMatchObject({ status: "committed", fastening: "barred" });
    expect(await ada(put as never)).toMatchObject({
      status: "refused",
      refusal: { code: "inaccessible" },
    });
    const lift = { kind: "mobility", action: { kind: "pickup", objectId: bar.objectId } } as const;
    expect(await ada(lift)).toMatchObject({ status: "committed" });
    expect(await ada(put as never)).toMatchObject({ status: "committed" });
    const open = {
      kind: "use",
      use: "open",
      targetId: "beacon.desk",
      toolId: "beacon.hammer",
    } as const;
    expect(await ada({ ...bar, targetId: open.targetId })).toMatchObject({
      status: "committed",
      fastening: "barred",
    });
    expect(
      await ada({
        kind: "mobility",
        action: { ...put.action, kind: "removeFromContainer" },
      } as never),
    ).toMatchObject({ status: "committed" });
    expect(await ada(open)).toMatchObject({ status: "refused", refusal: { code: "inaccessible" } });
    expect(await ada(lift)).toMatchObject({ status: "committed" });
    expect(await ada(open)).toMatchObject({ status: "committed" });
    expect(
      await ada({
        kind: "commons",
        action: { kind: "own-claim", objectId: "beacon.hammer" },
      } as never),
    ).toMatchObject({ status: "committed" });
    expect(
      await ada({ kind: "mobility", action: { kind: "drop", objectId: "beacon.hammer" } }),
    ).toMatchObject({ status: "committed" });
    expect(await bo({ kind: "force", target: "beacon.hammer" })).toMatchObject({
      status: "refused",
      refusal: { code: "not-yours" },
    });
  };
  await play((await call("play_join")).value, (await call("play_join")).value);
  const { events, replays } = journalOf(running);
  expect(
    (await events()).filter((e) => e.type === "visitor.sound").map((e) => e.payload.carries),
  ).toEqual([2, 2, 2]);
  await replays();
  const mine = (await call("play_start", { entry: "invited", time: "play" })).value;
  await play(mine, (await call("play_join", { invitation: mine.invitation })).value, true);
});
