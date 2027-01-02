// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Marked strikes and destructive referee rulings require matching confirmation, appear
//   in Why and replay without another model call.
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { recordedResponse } from "./referee-scenarios.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("warns before a marked strike or destructive ruling and replays the confirmed acts once", async () => {
  let calls = 0;
  await runNativeWorldOwnerJourney(
    "fixture+irreversible",
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
      );
      await owner.sql(
        `INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd) VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}',true,1000000)`,
      );
      const issue = async (
        key: string,
        revision: bigint | null,
        type: string,
        fields: object,
        status = 200,
      ) => {
        const result = await owner.submit({
          ...advanceCommand(owner.world, key, 0n, revision),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(status);
        if (key === "lethal") expect(JSON.stringify(result.body)).not.toContain("beacon.master");
        return decodeCanonicalNode(result.body);
      };
      const why = async (eventId: string) => {
        const result = await owner.request("/v1/runtime/why", {
          version: 1,
          ...owner.scope,
          eventId,
        });
        expect(result.status).toBe(200);
        return decodeRecordedWhy(result.body);
      };
      const warning = (reason: string) => ({
        value: { refusal: { code: "confirmation-required", reason } },
        events: [],
      });
      await issue("join", null, "visitor.join", {});
      const toolId = "beacon.hammer";
      const desk = { toolId, targetId: "beacon.desk", use: "strike" };
      const chair = { ...desk, targetId: "beacon.chair" };
      expect(await issue("dent", 0n, "visitor.use", chair)).toMatchObject({
        events: [{ type: "visitor.use", payload: { ...chair, condition: { mark: 3 } } }],
      });
      expect(await issue("desk", 1n, "visitor.use", desk, 409)).toMatchObject(
        warning("This will permanently change Desk."),
      );
      expect(
        await issue("swap", 1n, "visitor.use", { ...chair, confirmCommandId: "desk" }, 409),
      ).toMatchObject({ events: [], value: { refusal: { code: "invalid-input" } } });
      const strike = () =>
        issue("strike", 1n, "visitor.use", { ...desk, confirmCommandId: "desk" });
      const result = await strike();
      expect(result).toMatchObject({
        events: [
          { type: "visitor.use", payload: { ...desk, confirmed: true, condition: { mark: 3 } } },
        ],
      });
      expect(await strike()).toEqual(result);
      expect((await why("strike:event:0")).visitorUse).toEqual({
        ...desk,
        confirmed: true,
        eventId: "strike:event:0",
      });

      const glass = {
        toolId,
        targetId: "beacon.glass",
        action: "Smash the glass with the hammer.",
      };
      expect(await issue("smash", 2n, "visitor.referee", glass, 409)).toMatchObject(
        warning("This will permanently break Glass."),
      );
      const smash = () =>
        issue("break", 2n, "visitor.referee", { ...glass, confirmCommandId: "smash" });
      const ruling = await smash();
      expect(ruling).toMatchObject({
        events: [
          {
            type: "visitor.referee",
            payload: {
              effect: { transition: { targetId: glass.targetId, condition: { broken: true } } },
              outcome: { changed: true, confirmed: true },
            },
          },
        ],
      });
      expect(await smash()).toEqual(ruling);
      expect((await why("break:event:0")).visitorReferee).toMatchObject({
        eventId: "break:event:0",
        changed: true,
        confirmed: true,
      });
      expect(calls).toBe(1);
      await issue("discover", null, "visitor.sense", { action: { kind: "listen" } });
      const blow = {
        toolId,
        targetId: "visitor-object-0",
        action: "Strike the keeper with the hammer.",
      };
      expect(await issue("warn", 3n, "visitor.referee", blow, 409)).toMatchObject(
        warning("This will end Keeper’s life."),
      );
      const confirm = () =>
        issue("lethal", 3n, "visitor.referee", { ...blow, confirmCommandId: "warn" });
      const lethal = await confirm();
      expect(lethal).toMatchObject({
        events: [
          {
            type: "visitor.referee",
            payload: { effect: { transition: { targetId: blow.targetId, killed: true } } },
          },
          { type: "lifecycle.died" },
        ],
      });
      expect(
        await owner.sql(
          "SELECT payload->>'lifecycleActorId' FROM clockgrove.events WHERE event_id='lethal:event:1'",
        ),
      ).toBe("beacon.master");
      expect(await confirm()).toEqual(lethal);
      await expectHistoryReplayInert(owner, async () => calls);
      expect(calls).toBe(2);
    },
    {
      async modelTransport() {
        calls++;
        return recordedResponse(
          calls === 1 ? '{"proposal":{"kind":"destroy"}}' : '{"proposal":{"kind":"kill"}}',
        );
      },
    },
  );
});
