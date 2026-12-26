// test-tier: 0
// test-seconds: 20
// test-claim: In a hosted world a player sends two characters off with an order each, another visitor
//   stops one of them on the way, and the player's account shows one report and one silence, as does
//   Why to them; an inspector's Why shows where the other stopped, before it was ever carried out; and replaying the journal changes nothing

import { decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeVisitorReceipt } from "../../../packages/client/src/index.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const [KEEPER, PILOT] = ["beacon.master", "beacon.pilot"];
const DAY = 86_400_000n;

it("tells of one order and is silent of the one whose carrier was stopped", async () => {
  await runNativeWorldOwnerJourney("fixture+orders", async (town) => {
    const { scope, post, command } = await startPrivateWorld(town, true);
    const act = async (type: string, payload: object, who?: string) => {
      const { body, commandId } = await command(type, payload, who);
      return { commandId, answer: decodeVisitorReceipt(body).answer };
    };
    const now = async () =>
      BigInt(
        await town.sql(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${scope.worldId}' AND space_id='${scope.spaceId}'`,
        ),
      );
    // Three hours at a time, which one command's budget holds.
    const until = async (target: bigint) => {
      for (let at = await now(); at < target; at = await now()) {
        const targetTime = at + 10_800_000n < target ? at + 10_800_000n : target;
        await command("world.advance", { targetTime, maxInputs: 1024, maxEvents: 4096 });
      }
    };
    const look = async (who?: string) =>
      (await post("visitors/look", {}, who)).body as {
        entities: { id: string }[];
        orders?: { characterId: string; word: { says: string } | null }[];
      };

    await act("visitor.join", {}, PERSON);
    await act("visitor.join", {});
    await act("visitor.move", { exit: "north" });
    const send = (characterId: string, place: string, objectId: string) =>
      act(
        "visitor.order",
        { characterId, place, task: { kind: "find", objectId }, word: "return" },
        PERSON,
      );
    const stopped = await send(KEEPER, "beacon.tower", "beacon.lamp");
    const heard = await send(PILOT, "beacon.gallery", "beacon.lamp");
    expect([stopped.answer, heard.answer].map((answer) => answer?.outcome)).toEqual([
      "sent",
      "sent",
    ]);
    expect((await look(PERSON)).orders?.map(({ word }) => word)).toEqual([null, null]);

    // The keeper comes through the gallery, where the other visitor stops them.
    const start = await now();
    const met = async () => (await look()).entities.some(({ id }) => id === KEEPER);
    for (let minute = 1n; !(await met()) && minute < 30n; minute += 1n)
      await until(start + minute * 60_000n);
    expect((await act("visitor.question", { characterId: KEEPER })).answer?.reason).toMatch(
      /^The keeper says they were sent from the .+ to see whether the lamp is in the .+\.$/u,
    );
    await act("visitor.detain", { characterId: KEEPER });
    await until((await now()) + DAY + 3_600_000n);

    const { orders } = await look(PERSON);
    expect(orders).toMatchObject([
      { characterId: KEEPER, word: null },
      {
        characterId: PILOT,
        word: { says: expect.stringMatching(/the lamp was not to be found/u) },
      },
    ]);
    // Nothing in the account tells a lost order from one that is late.
    expect(JSON.stringify(orders)).not.toMatch(/stopped|lost|kept/u);

    const asked = async (commandId: string, who?: string) => {
      const answer = await post("why", { commandId }, who);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return {
        orderSteps: decodeRecordedWhy(answer.body).orderSteps,
        text: JSON.stringify(answer.body),
      };
    };
    const why = async (commandId: string) => (await asked(commandId)).orderSteps!;
    const lost = await why(stopped.commandId);
    expect(lost.map(({ step }) => step)).not.toContain("tried");
    expect(lost.at(-1)).toMatchObject({
      step: "stopped",
      cause: "kept",
      objectId: KEEPER,
      spaceId: "beacon.gallery",
    });
    // Who gave them has only an observer's Why, which says no more of an order than the word that came.
    for (const { commandId } of [stopped, heard]) {
      const steps = await why(commandId);
      const told = await asked(commandId, PERSON);
      expect(told.orderSteps).toBeUndefined();
      for (const { eventId } of steps.slice(1)) expect(told.text).not.toContain(eventId);
    }
    expect((await why(heard.commandId)).map(({ step }) => step)).toEqual([
      "given",
      "moved",
      "tried",
      "moved",
      "arrived",
      "reported",
    ]);

    const calls = async () =>
      Number(
        await town.sql("SELECT count(*) FROM clockgrove.usage_events WHERE category='model_call'"),
      );
    await expectHistoryReplayInert({ ...town, scope }, calls);
  });
}, 90_000);
