// test-tier: 1
// test-seconds: 50
// test-claim: A shared wait returns its blockers immediately and advances only on matching waits or explicit standing permission.
// test-reason: The invitation, locked roster, persisted choices and replies cross HTTP, guest tools and PostgreSQL.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("skips only with every player's word", { timeout: 120_000 }, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("friends", true, undefined, { time: "play" });
  const mine = (await call("start_world", { key: "friends" })).value;
  const { token, invitation, world: scope } = mine;
  const clock = async () =>
    Number(
      await truthOf(fixture as never)(
        `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${scope.worldId}'`,
      ),
    );
  const born = await clock();
  const minutes = async () => ((await clock()) - born) / 60_000;
  const sleep = async (who: string, fields: object) => {
    const { value } = await call("shared_sleep", { token: who, ...fields });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return value.outcome;
  };
  const friend = (await call("enter_world", { invitation })).value;
  expect(friend.skipQuestion).toContain("may the others skip ahead without you?");
  const held = { minutes: 7, key: "first" };
  expect((await sleep(token, held)).waitingFor).toEqual([friend.personaId]);
  expect(await minutes()).toBe(0);
  await sleep(friend.token, { minutes: 4 });
  expect(await minutes()).toBe(4);
  expect((await sleep(token, held)).waitingFor).toEqual([friend.personaId]);
  expect((await sleep(token, { minutes: 6 })).waitingFor).toEqual([friend.personaId]);
  expect((await call("shared_say", { token, text: "Still awake." })).value.outcome.status).toBe(
    "committed",
  );
  expect((await sleep(friend.token, { allowSkip: true })).allowSkip).toBe(true);
  expect(await minutes()).toBe(4);
  await sleep(token, { minutes: 2 });
  await sleep(token, { minutes: 3 });
  expect(await minutes()).toBe(9);
  await sleep(friend.token, { allowSkip: false });
  expect((await sleep(token, { minutes: 1 })).waitingFor).toEqual([friend.personaId]);
  expect(await minutes()).toBe(9);
  await sleep(friend.token, { allowSkip: true });
  expect(await minutes()).toBe(10);

  // One guest answers at entry. A signed-in player joins through the client builder.
  const other = (await call("enter_world", { invitation, allowSkip: true })).value;
  expect(other.as).toBe("play");
  const send = poster(world.origin);
  const post = async (path: string, body: object) => {
    const response = await send("/v1/runtime/" + path, body, world.owner.credential);
    expect(response.status, path).toBe(200);
    return response.json();
  };
  const entered = (await post("private-worlds/enter", {
    version: 1,
    ...world.scope,
    invitation,
  })) as { skipQuestion: string };
  expect(entered.skipQuestion).toContain("allowSkip");
  const act = async (action: Parameters<typeof visitorRequest>[2]) => {
    const context = await post("visitors/context", { version: 1, ...scope });
    const { body } = visitorRequest(scope, context, action);
    const result = decodeCanonicalNode(await post("commands", body));
    expect(result).toMatchObject({ value: { status: "committed" } });
    return result;
  };
  await act({ kind: "join", allowSkip: true });
  await sleep(token, { minutes: 2 });
  expect(await minutes()).toBe(12);
  await act({ kind: "wait", allowSkip: false });
  expect((await sleep(token, { minutes: 3 })).waitingFor).toHaveLength(1);
  expect(await minutes()).toBe(12);
  const receipt = await act({ kind: "wait", minutes: 5 });
  expect(JSON.stringify(receipt, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain(
    '"skip"',
  );
  expect(await minutes()).toBe(15);
});
