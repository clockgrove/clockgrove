// test-tier: 1
// test-seconds: 15
// test-claim: In a private world a person plays a recording to a character and asks about it, and the model answers from what it heard; why, status and history answer there, and the town's owner reads its journal, runtime state and the answer's context, which the person may not.
// test-reason: Talk, media, why and the owner's views cross the HTTP routes, grants copied at entry, the place's owner and perception passes.
import type { ContextInspection } from "@clockgrove/contracts";
import { decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { RECORDING } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("answers, explains and shows a private world by the town's own routes", async () => {
  await runNativeWorldOwnerJourney(
    "fixture+recordings",
    async (town) => {
      const { scope, post, act, talk, enter } = await startPrivateWorld(town);
      await act("visitor.join", {}, PERSON);
      await act("visitor.move", { exit: "north" }, PERSON);
      const played = await act("visitor.play", { target: "Chest" }, PERSON);

      // The keeper beside the chest heard the recording; the pilot by the door did not.
      const question = "What do you remember of the beacon?";
      const heard = await talk("beacon.master", question, PERSON);
      expect(heard.session.scope).toEqual(scope);
      expect(heard.turn).toMatchObject({ model: "scripted-fixture-v1", state: "completed" });
      expect(heard.reply.text).toContain("episode visitor.media beacon.chest in beacon.gallery");
      expect(heard.reply.text).toContain(JSON.stringify(RECORDING));
      expect((await talk("beacon.pilot", question, PERSON)).reply.text).toBe("I don't know.");

      const why = decodeRecordedWhy((await post("why", { commandId: played }, PERSON)).body);
      expect(why).toMatchObject({ ...scope, receiptStatus: "committed" });
      expect(why.grounding.citations).toMatchObject([{ eventId: `${played}:event:0` }]);

      // The town's owner is not in it, and does nothing there; they have an owner's views.
      await act("visitor.join", {}, undefined, 403);
      expect((await post("visitors/look")).status).toBe(403);
      const { sessionId } = heard.session;
      expect(await post("world-status")).toMatchObject({
        status: 200,
        body: { ...scope, clock: { simulationTime: "100000" } },
      });
      const history = await post("residents/history", { actorId: "beacon.master" });
      expect(history).toMatchObject({ status: 200, body: { ...scope, actorId: "beacon.master" } });
      const inspect = (view: string, credential?: string) =>
        town.request(`/v1/runtime/${view}`, { schemaVersion: 1, ...scope }, credential);
      const journal = (await inspect("journal")).body as { events: { eventId: string }[] };
      expect(journal.events[0]).toMatchObject({ type: "visitor.media", commandId: played });
      expect((await inspect("runtime-state")).status).toBe(200);
      const context = await post("context/inspect", { sessionId, turn: 1 });
      expect((context.body as ContextInspection).manifest.entries).toContainEqual(
        expect.objectContaining({ source: "episode", decision: "included" }),
      );

      // The person who started it gained no owner's right there.
      const refused = { status: 403, body: { error: "authorization_refused" } };
      for (const view of ["journal", "runtime-state"])
        expect(await inspect(view, PERSON), view).toEqual(refused);
      expect(await post("context/inspect", { sessionId, turn: 1 }, PERSON)).toEqual(refused);

      // Asked in to watch, the owner sees the entry place as it is: what a player holds is not lying there.
      const { body } = await post("private-worlds/invite", { kind: "watch" }, PERSON);
      const { invitation } = body as { invitation: string };
      expect(await enter({ invitation })).toMatchObject({ status: 200, body: { as: "watch" } });
      const lying = async () => {
        const look = await post("visitors/look");
        expect(look).toMatchObject({ status: 200, body: { watching: true } });
        return (look.body as { entities: { id: string }[] }).entities.map(({ id }) => id);
      };
      expect(await lying()).toContain("beacon.hammer");
      await act("visitor.move", { exit: "south" }, PERSON);
      const hammer = { kind: "pickup", objectId: "beacon.hammer" };
      await act("visitor.mobility", { action: hammer }, PERSON);
      expect(await lying()).not.toContain("beacon.hammer");
      await act("visitor.join", {}, undefined, 403);
    },
    { referenceModel: true },
  );
}, 60_000);
