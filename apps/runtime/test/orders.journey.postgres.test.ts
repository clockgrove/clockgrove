// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: In a hosted world a player sends two characters off with an order each, another visitor
//   stops one of them on the way, and the player's account shows one report and one silence, as does
//   Why to them; an inspector's Why shows where the other stopped, before it was ever carried out; the player's
//   notebook has the no, the word and the lesson each by whoever gave it, a preview's starts at its fork, and
//   replaying the journal changes nothing
import { decodeNotebookPage, decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeVisitorReceipt } from "../../../packages/client/src/index.js";
import {
  PERSON,
  privatePersona,
  privateWorld,
  startPrivateWorld,
} from "./private-world-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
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
    const knots = { kind: "teach", knowHow: "knots" };
    await act("visitor.commons", { action: { kind: "read", objectId: "beacon.desk" } });
    const pupil = await privatePersona(town, scope.worldId, PERSON);
    await act("visitor.commons", { action: { ...knots, to: pupil } });
    await command("visitor.ask", { characterId: KEEPER, action: knots }, PERSON, 409);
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

    // The notebook of whoever sent them has the no, the word brought back and who taught them, by name.
    const read = async (about: string) => {
      const asked = { scope: { version: 1, ...scope }, about };
      const { entries } = decodeNotebookPage((await post("visitors/notebook", asked, PERSON)).body);
      return entries.filter(({ kind, text }) => kind === "told" || text.includes("teaches"));
    };
    const place = { kind: "place", id: "beacon.hall", name: "Lighthouse hall" };
    const told = (id: string, name: string, said: string) => ({
      kind: "told",
      by: { id, name, kind: "inhabitant" },
      said,
      about: [{ kind: "person", id, name }, place],
    });
    expect(await read(KEEPER)).toMatchObject([
      told(KEEPER, "Keeper", "The keeper will not do that when asked."),
      told(KEEPER, "Keeper", "The keeper sets out for the lantern room."),
    ]);
    const word = "The pilot says: the lamp was not to be found in the chart gallery.";
    expect(await read(PILOT)).toMatchObject([
      told(PILOT, "Pilot", "The pilot sets out for the chart gallery."),
      told(PILOT, "Pilot", word),
    ]);
    const teacher = {
      kind: "person",
      id: await privatePersona(town, scope.worldId),
      name: "A visitor",
    };
    expect(await read(teacher.id)).toMatchObject([
      { text: "A visitor teaches you tying knots.", about: [teacher, place] },
    ]);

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

    // A preview's notebook starts at its fork.
    await town.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')
      WHERE principal_id='principal-runtime'`);
    const live = await privateWorld(town, town.scope);
    await live.command("visitor.join", {});
    const { branchTimelineId: timelineId } = await forkFixtureWorld(town, "noted");
    const noted = async (timelineId: string) => {
      const asked = { scope: { version: 1, ...town.scope, timelineId } };
      const { entries } = decodeNotebookPage((await live.post("visitors/notebook", asked)).body);
      return entries.map(({ eventId }) => eventId);
    };
    expect(await noted(timelineId)).toEqual([]);
    const north = advanceCommand(town.world, "preview-north", 0n, null);
    const moved = await town.submit(
      {
        ...north,
        target: { ...north.target, timelineId },
        type: "visitor.move",
        payload: { schemaVersion: 1, exit: "north" },
      },
      { timelineId },
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await noted(timelineId)).toEqual(["preview-north:event:0"]);
    expect(await noted(town.scope.timelineId)).toEqual(["town-1:event:0"]);
  });
}, 90_000);
