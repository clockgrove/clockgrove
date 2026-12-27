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
    facts: [
      { subject: "beacon.axe-01", fact: "mass", value: 500 },
      { subject: "beacon.axe-01", fact: "material", value: "wood" },
      { subject: "beacon.chair", fact: "mass", value: 5000 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ],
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
  const ana = (await call("play_start")).value;
  const { token } = ana;
  const scope = await guestScope(world.origin, token);
  expect(scope.worldId).not.toBe(world.scope.worldId);
  const post = poster(world.origin);
  const send = async (action: VisitorAction) => {
    const context = await post("/v1/runtime/visitors/context", { version: 1, ...scope }, token);
    const { body, commandId } = visitorRequest(scope as never, await context.json(), action);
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
  expect(read.look.knowHow).toEqual([lock]);
  const taken = await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(taken.look.tiredness).toEqual({ level: 1, limit: 2 });
  expect(await send({ kind: "wait", minutes: 1 })).toMatchObject({ status: "committed" });
  expect((await call("play_look", { token })).value.look.tiredness).toEqual({ level: 0, limit: 2 });
  const worked = await play({ ...strike, toolId: hammer });
  expect(worked.look.knowHow).toEqual([lock, glass]);
  const bo = (await call("play_join", { invitation: ana.invitation })).value;
  await play({ kind: "teach", knowHow: lock.id, to: bo.personaId });
  expect((await call("play_look", { token: bo.token })).value.look.knowHow).toEqual([lock]);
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

  const rest = async () => {
    expect(await send({ kind: "wait", minutes: 1 })).toMatchObject({ status: "committed" });
  };
  await rest();
  const held = await play({ kind: "carry", act: "pickup", thingId: hammer });
  const unlock = { kind: "unfasten", target: "north" };
  const lockDoor = { kind: "fasten", target: "north" };
  const force = { kind: "force", target: "north" };
  expect(held.may.act).toEqual(
    expect.arrayContaining([unlock, force, { kind: "hit" }, { kind: "bar" }, { kind: "brace" }]),
  );
  expect(held.may.act).not.toContainEqual(lockDoor);
  const opened = await play(unlock);
  expect(opened.outcome.fastening).toBe("open");
  expect(opened.may.act).toContainEqual(lockDoor);
  expect(opened.may.act).not.toContainEqual(force);
  expect((await play(lockDoor)).outcome.fastening).toBe("fastened");
  expect((await play(force)).outcome.fastening).toBe("held");
  await rest();
  const tools = { toolId: hammer, targetId: desk };
  const hit = await play({ kind: "hit", ...tools });
  expect(hit.may.act).toContainEqual({ kind: "mend" });
  const repaired = await play({ kind: "mend", ...tools, materialId: "beacon.axe-01" });
  expect(repaired.may.act).not.toContainEqual({ kind: "mend" });
  await rest();
  const barred = await play({ kind: "bar", objectId: "beacon.chair", targetId: chest });
  expect(barred.outcome.fastening).toBe("barred");
  expect(barred.may.act).not.toContainEqual({ kind: "bar" });
  const braced = await play({ kind: "brace", objectId: hammer, exit: "north" });
  expect(braced.may.act).not.toContainEqual({ kind: "brace" });
});
