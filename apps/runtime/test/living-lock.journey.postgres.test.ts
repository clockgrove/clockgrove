// test-tier: 1
// test-seconds: 16
// test-claim: Private guests learn and teach through play_act and work the same lock through the client.
// test-reason: The HTTP command and MCP look share one visitor, knowledge and door on PostgreSQL.
import { expect, it } from "vitest";
import {
  decodeVisitorCommandResult,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("reads, works out and teaches in a private lighthouse and opens and braces its door", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const desk = "beacon.desk";
  const chest = "beacon.chest";
  const lock = { id: "simple-locks", name: "picking a simple lock" };
  const glass = { id: "glass-cutting", name: "breaking glass cleanly" };
  const strike = { kind: "use", use: "strike", targetId: desk };
  const uses: Record<string, object> = {
    [hammer]: { toolUses: ["strike", "open"] },
    [desk]: { targetUses: ["strike", "open"], visitorUses: ["strike", "open"] },
  };
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("lock", true, undefined, {
    time: "play",
    // A post-commit rain change can invalidate the move between state and submission.
    steadyWeather: true,
    policy: ({ entities }) => ({
      livingOnly: true,
      entities: entities.map((item) => ({ ...item, ...uses[item.id] })),
      knowHow: [
        { ...lock, opens: [{ use: "open", targetId: desk }], readIn: [chest] },
        { ...glass, opens: [{ use: "strike", targetId: hammer }], workedOutBy: strike },
      ],
      tiredness: { limit: 2, restMs: 60000 },
      actLengths: { pickup: 0 },
      fastenings: [
        {
          id: "beacon.blue-door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: hammer,
          withstands: 60,
        },
      ],
    }),
  });
  const ana = (await call("play_start", { name: "Ana" })).value;
  const { token } = ana;
  const scope = await guestScope(world.origin, token);
  expect(scope.worldId).not.toBe(world.scope.worldId);
  const post = poster(world.origin);
  const send = async (action: VisitorAction) => {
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
    const answer = await post("/v1/runtime/commands", body, token);
    return decodeVisitorCommandResult(await answer.json(), commandId);
  };
  const play = async (action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
    return value;
  };
  expect(await send({ kind: "move", exit: "north" })).toMatchObject({
    status: "refused",
    refusal: {
      code: "fastened",
      reason:
        "The way north will not give: a lock holds it. You see a keyhole. It does not give at all when you lean on it.",
    },
  });
  const read = await play({ kind: "read", objectId: chest });
  const readLock = { ...lock, source: "read", by: "Chest" };
  expect(read.outcome.learned).toEqual([lock.id]);
  expect(read.look.knowHow).toEqual([readLock]);
  const taken = await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(taken.look.tiredness).toEqual({ level: 1, limit: 2 });
  expect(await send({ kind: "wait", minutes: 1 })).toMatchObject({ status: "committed" });
  expect((await call("play_look", { token })).value.look.tiredness).toEqual({ level: 0, limit: 2 });
  const worked = await play({ ...strike, toolId: hammer });
  expect(worked.outcome.learned).toEqual([glass.id]);
  expect(worked.look.knowHow).toEqual([
    readLock,
    { ...glass, source: "worked-out", by: { act: "strike", target: "Desk" } },
  ]);
  const bo = (await call("play_join", { invitation: ana.invitation })).value;
  expect(
    (await play({ kind: "teach", knowHow: lock.id, to: bo.personaId })).outcome,
  ).not.toHaveProperty("learned");
  expect((await call("play_look", { token: bo.token })).value.look.knowHow).toEqual([
    { ...lock, source: "told", by: "Ana" },
  ]);
  expect(await send({ kind: "move", exit: "north" })).toMatchObject({
    status: "refused",
    refusal: {
      code: "fastened",
      reason:
        "The way north will not give: a lock holds it. You see a keyhole. It does not give at all when you lean on it. Something you carry might fit the keyhole.",
    },
  });
  expect(await send({ kind: "unfasten", target: "north" })).toMatchObject({
    status: "committed",
    fastening: "open",
  });
  expect(await send({ kind: "fasten", target: "north" })).toMatchObject({
    status: "committed",
    fastening: "fastened",
  });
  expect(await send({ kind: "force", target: "north", toolId: hammer })).toMatchObject({
    status: "committed",
    fastening: "held",
  });
  expect(await send({ kind: "brace", objectId: hammer, exit: "north" })).toMatchObject({
    status: "committed",
  });
});
