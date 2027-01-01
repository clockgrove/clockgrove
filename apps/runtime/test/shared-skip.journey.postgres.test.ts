// test-tier: 1
// test-seconds: 20
// test-claim: A shared wait returns its blockers immediately and advances only on matching waits or explicit standing permission.
// test-reason: The invitation, locked roster, persisted choices and replies cross HTTP, guest tools and PostgreSQL.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeVisitorReceipt, visitorRequest } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("skips only with every player's word", { timeout: 120_000 }, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("friends", true, undefined, { time: "play" });
  const mine = (await call("play_start", {})).value;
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
    const { value } = await call("sleep", { token: who, ...fields });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return value.outcome;
  };
  const friend = (await call("play_join", { invitation })).value;
  expect(friend.skipQuestion).toContain("may the others skip ahead without you?");
  const held = { minutes: 7, key: "first" };
  expect((await sleep(token, held)).waitingFor).toEqual([friend.personaId]);
  expect(await minutes()).toBe(0);
  await sleep(friend.token, { minutes: 4 });
  expect(await minutes()).toBe(4);
  expect((await sleep(token, held)).waitingFor).toEqual([friend.personaId]);
  expect((await sleep(token, { minutes: 6 })).waitingFor).toEqual([friend.personaId]);
  expect((await call("say", { token, text: "Still awake." })).value.outcome.status).toBe(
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
  const other = (await call("play_join", { invitation, allowSkip: true })).value;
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
  // Give the signed-in member the same persona as the friend before placing them.
  await truthOf(fixture as never)(
    `UPDATE clockgrove.world_memberships SET persona_id='${friend.personaId}'
      WHERE world_id='${scope.worldId}' AND principal_id='${world.owner.principalId}'`,
  );
  const act = async (action: Parameters<typeof visitorRequest>[2]) => {
    const context = await post("visitors/state", { remember: false, version: 1, ...scope });
    const { body } = visitorRequest(scope, (context as { command: unknown }).command, action);
    const response = await post("commands", body);
    const result = decodeCanonicalNode(response);
    expect(result).toMatchObject({ value: { status: "committed" } });
    expect(JSON.stringify(result, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain(
      '"skip"',
    );
    return decodeVisitorReceipt(response);
  };
  await act({ kind: "join", allowSkip: true });
  await sleep(token, { minutes: 2 });
  expect(await minutes()).toBe(12);
  expect((await act({ kind: "wait", allowSkip: false })).allowSkip).toBe(false);
  expect((await sleep(token, { minutes: 3 })).waitingFor).toEqual([friend.personaId]);
  expect(await minutes()).toBe(12);
  const receipt = await act({ kind: "wait", minutes: 5 });
  expect(receipt.waited?.simulationTime).toBe(String(born + 15 * 60_000));
  expect(await minutes()).toBe(15);

  await sleep(token, { allowSkip: true });
  await sleep(friend.token, { allowSkip: false });
  expect((await act({ kind: "wait", minutes: 2 })).waitingFor).toEqual([friend.personaId]);
  await call("say", { token: friend.token, text: "Good night." });
  expect(await minutes()).toBe(15);
  await call("play_leave", { token: friend.token });
  expect(await minutes()).toBe(17);
});
