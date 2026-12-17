import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("visits the lighthouse through authenticated commands and looks after reconnecting", async () => {
  await runNativeWorldOwnerJourney("fixture+visitors", async (owner) => {
    const look = () => owner.request("/v1/runtime/visitors/look", { version: 1, ...owner.scope });
    const visit = async (key: string, status: number, exit?: string) => {
      const result = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, null),
        type: exit === undefined ? "visitor.join" : "visitor.move",
        payload: { schemaVersion: 1, ...(exit === undefined ? {} : { exit }) },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      return decodeCanonicalNode(result.body);
    };
    expect(await look()).toMatchObject({
      status: 409,
      body: { code: "not-joined", reason: "Join as a visitor first." },
    });
    expect(await visit("join", 200)).toMatchObject({ value: { visitorSpaceId: "beacon.hall" } });
    expect(await visit("missing", 409, "up")).toMatchObject({
      value: { refusal: { reason: "There is no such exit here." } },
    });
    expect(await visit("store", 409, "east")).toMatchObject({
      value: { refusal: { reason: "Only lighthouse staff may enter the oil store." } },
    });
    expect(await visit("north", 200, "north")).toMatchObject({
      events: [
        {
          type: "VisitorTransition",
          attribution: {
            principalId: "principal-runtime",
            effectiveActorId: "persona-runtime",
            worldMembershipId: "membership-runtime",
            personaId: "persona-runtime",
            authorityDecisionId: "authority:north",
          },
        },
      ],
    });
    expect(
      await owner.sql(
        "SELECT outcome FROM clockgrove.authority_decisions WHERE authority_decision_id='authority:north'",
      ),
    ).toBe("allow");
    expect((await look()).body).toEqual({
      ok: true,
      spaceId: "beacon.gallery",
      name: "Chart gallery",
      description: "A brass rail holds old charts flat against the sea breeze.",
      exits: [
        { name: "south", to: "beacon.hall", destination: "Lighthouse hall" },
        { name: "up", to: "beacon.tower", destination: "Lantern room" },
      ],
      entities: [
        {
          id: "beacon.pilot",
          name: "Pilot",
          description: "A harbor pilot with a folded tide table.",
        },
      ],
    });
    expect(await visit("climb", 200, "up")).toMatchObject({
      value: { visitorSpaceId: "beacon.tower" },
    });
    await owner.hibernateSpace();
    expect(await visit("resume", 200)).toMatchObject({
      value: { visitorSpaceId: "beacon.tower", eventCount: 0 },
    });
    expect(await look()).toMatchObject({
      status: 200,
      body: { spaceId: "beacon.tower", entities: [{ name: "Lamp" }] },
    });
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:no-op'] WHERE principal_id='principal-runtime'",
    );
    const reason = "You do not have permission to visit this world.";
    expect(await visit("denied", 403)).toMatchObject({ value: { status: "denied", reason } });
    expect(await look()).toMatchObject({ status: 403, body: { reason } });
  });
});
