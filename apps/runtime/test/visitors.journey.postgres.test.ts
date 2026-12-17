import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand, commandCounts } from "./world-fixture.js";
import { configureAutonomousOwner } from "./world-owner/autonomous-parity.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("visits the lighthouse through authenticated commands and looks after reconnecting", async () => {
  const prompts: string[] = [];
  const pilotTransport = async (request: Request) => {
    prompts.push(await request.text());
    const parts = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: '{"reply":"Hello.","command":null}' },
      { type: "text-end", id: "t" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
      },
    ];
    return new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const journey = async (owner: NativeWorldOwner) => {
    const look = () => owner.request("/v1/runtime/visitors/look", { version: 1, ...owner.scope });
    const submit = (key: string, exit?: string) =>
      owner.submit({
        ...advanceCommand(owner.world, key, 0n, null),
        type: exit === undefined ? "visitor.join" : "visitor.move",
        payload: { schemaVersion: 1, ...(exit === undefined ? {} : { exit }) },
      });
    const visit = async (key: string, status: number, exit?: string) => {
      const result = await submit(key, exit);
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
    expect
      .soft(
        await owner.sql(
          "SELECT outcome||'|'||reason_code FROM clockgrove.authority_decisions WHERE authority_decision_id='authority:store'",
        ),
      )
      .toBe("deny|entry-denied");
    const north = await visit("north", 200, "north");
    expect(north).toHaveProperty("events.0.payload", {
      kind: "moved",
      fromSpaceId: "beacon.hall",
      exit: "north",
      spaceId: "beacon.gallery",
    });
    expect(await visit("north", 200, "north")).toEqual(north);
    expect(north).toMatchObject({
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
    await owner.sql(`UPDATE clockgrove.world_memberships
      SET grants=array_append(grants,'runtime:world-observe'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
    const session = decodeConversationSession(
      (
        await owner.request("/v1/runtime/conversations/create", {
          version: 1,
          ...owner.scope,
          actorId: "beacon.pilot",
        })
      ).body,
    );
    const askPilot = async (messageId: string) => {
      prompts.length = 0;
      const reply = await owner.request("/v1/runtime/talk", {
        version: 1,
        ...owner.scope,
        sessionId: session.sessionId,
        messageId,
        text: "Can you see me?",
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(prompts).toHaveLength(1);
      return prompts[0];
    };
    const here = await askPilot("together");
    expect(here).toContain("You saw the visitor speaking to you arrive.");
    expect(here).toContain("The visitor speaking to you is here with you.");
    expect(here).not.toContain("You saw the visitor speaking to you leave.");
    const clock = (type: "PauseWorld" | "ResumeWorld") =>
      owner.submit({
        ...advanceCommand(owner.world, type, 0n, null),
        type,
        payload: { schemaVersion: 1 },
      });
    // The fixture earns one millisecond per wall millisecond across the hourly weather boundary.
    const wall = BigInt(Date.now());
    await configureAutonomousOwner(owner, wall, 4, false);
    expect(
      (await owner.submit(advanceCommand(owner.world, "near-hour", 3_599_000n, null))).status,
    ).toBe(200);
    expect((await clock("ResumeWorld")).status).toBe(200);
    await configureAutonomousOwner(owner, wall + 21_000n, 4, false);
    expect(await visit("climb", 200, "up")).toMatchObject({
      value: { visitorSpaceId: "beacon.tower" },
    });
    expect
      .soft(
        await owner.sql(
          "SELECT string_agg(simulation_time::text, ',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type='weather.transitioned' OR command_id='climb'",
        ),
      )
      .toBe("3600000,3620000");
    expect((await clock("PauseWorld")).status).toBe(200);
    await owner.hibernateSpace();
    expect(await visit("resume", 200)).toMatchObject({
      value: { visitorSpaceId: "beacon.tower", eventCount: 0 },
    });
    expect(await look()).toMatchObject({
      status: 200,
      body: { spaceId: "beacon.tower", entities: [{ name: "Lamp" }] },
    });
    const gone = await askPilot("after-climb");
    expect(gone).toContain("You saw the visitor speaking to you leave.");
    expect(gone).not.toContain("The visitor speaking to you is here with you.");
    expect(gone).not.toContain("beacon.tower");
    const partial = await owner.submit(
      advanceCommand(owner.world, "chunk", 4_800_000n, null, { maxInputs: 1, maxEvents: 256 }),
    );
    expect(decodeCanonicalNode(partial.body)).toMatchObject({ value: { complete: false } });
    expect(await submit("during-chunk", "down")).toEqual({
      status: 409,
      body: { error: "world_continuation_pending" },
    });
    expect(await commandCounts(owner.sql, "during-chunk")).toBe("0|0|0");
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:no-op'] WHERE principal_id='principal-runtime'",
    );
    const reason = "You do not have permission to visit this world.";
    expect(await visit("denied", 403)).toMatchObject({ value: { status: "denied", reason } });
    expect(await look()).toMatchObject({ status: 403, body: { reason } });
  };
  await runNativeWorldOwnerJourney("fixture+visitors", journey, { pilotTransport });
});
