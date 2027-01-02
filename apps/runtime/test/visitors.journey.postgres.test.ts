// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A member joins, looks and moves through the native owner and reconnects at the same
//   lighthouse room
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  decodeConversationSession,
  decodeObserverSceneMessage,
  decodeRecordedWhy,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type ScenePerception,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { judgeResponse } from "./reply-judge.js";
import { advanceCommand, commandCounts } from "./world-fixture.js";
import { configureAutonomousOwner } from "./world-owner/autonomous-parity.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("visits the lighthouse through authenticated commands and looks after reconnecting", async () => {
  const prompts: string[] = [];
  const pilotTransport = async (request: Request) => {
    const body = await request.text();
    const judged = request.url.endsWith("/decision-model") && judgeResponse(body);
    if (judged) return judged;
    prompts.push(body);
    const parts = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: '{"reply":[{"text":"Hello."}],"command":null}' },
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
    const client = new WorldClient("http://local.test", {
      fetch: (input, init) => owner.fetch(new Request(input, init)),
    });
    const scope = decodeBrowserScope(owner.scope);
    const map = () => client.readVisitorMap(owner.token, scope, new AbortController().signal);
    const look = (timelineId = owner.scope.timelineId) =>
      owner.request("/v1/runtime/visitors/state", { version: 1, ...owner.scope, timelineId });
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
    expect(await map()).toEqual({ version: 1, ...scope, places: [] });
    expect(await visit("join", 200)).toMatchObject({ value: { visitorSpaceId: "beacon.hall" } });
    expect((await map()).places).toEqual([
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        light: "ambient",
        exits: [
          { name: "north", taken: false },
          { name: "east", taken: false },
        ],
      },
    ]);
    expect((await look()).body).toHaveProperty("exits", [{ name: "north" }, { name: "east" }]);
    expect(
      (await client.readVisitorLook(owner.token, scope, new AbortController().signal)).exits,
    ).toEqual([{ name: "north" }, { name: "east" }]);
    const objectId = "beacon.hammer";
    const containerId = "beacon.chest";
    const desk = await owner.submit({
      ...advanceCommand(owner.world, "stash-desk", 0n, 0n),
      type: "containment.put",
      payload: { schemaVersion: 1, objectId: "beacon.desk", containerId },
    });
    expect(decodeCanonicalNode(desk.body)).toMatchObject({
      value: { refusal: { code: "precondition-failed", check: "containment.mobility" } },
    });
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')
      WHERE principal_id='principal-runtime' AND NOT ('runtime:world-author'=ANY(grants))`);
    const { branchTimelineId: timelineId } = await forkFixtureWorld(owner, "visitor-preview");
    expect((await look(timelineId)).body).toMatchObject({ ok: true, inventory: [] });
    const command = advanceCommand(owner.world, "preview-pickup", 0n, 0n);
    const preview = await owner.submit(
      {
        ...command,
        target: { ...command.target, timelineId },
        type: "visitor.mobility",
        payload: { schemaVersion: 1, action: { kind: "pickup", objectId } },
      },
      { timelineId },
    );
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect((await look(timelineId)).body).toMatchObject({ inventory: [objectId] });
    expect((await look()).body).toMatchObject({ inventory: [] });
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
    expect(
      (await client.readVisitorLook(owner.token, scope, new AbortController().signal)).moves,
    ).toBe(1);
    expect((await look()).body).toEqual({
      command: {
        version: 1,
        ...owner.scope,
        personaId: "persona-runtime",
        worldMembershipId: "membership-runtime",
        routingEpoch: "1",
        authorityEpoch: "1",
        partitionRevision: expect.stringMatching(/^\d+$/u),
      },
      news: { version: 1, items: [], speech: [], perceived: [] },
      ok: true,
      abilities: {
        body: "visitor",
        hands: 2,
        mends: [],
        needs: [],
        reach: "ordinary",
        senses: ["sight", "touch", "smell", "hearing", "taste"],
        strength: "ordinary",
      },
      introduction: {},
      inventory: [],
      spaceId: "beacon.gallery",
      light: "ambient",
      visibleFacts: [
        {
          subject: "here",
          fact: "light",
          value: "bright",
          words: "It is day. The light is bright.",
          senses: ["sight"],
        },
      ],
      moves: 1,
      name: "Chart gallery",
      description: "A brass rail holds old charts flat against the sea breeze.",
      exits: [{ name: "south", to: "beacon.hall", destination: "Lighthouse hall" }, { name: "up" }],
      entities: [
        {
          id: "beacon.pilot",
          name: "Pilot",
          description: "A harbor pilot with a folded tide table.",
        },
      ],
    });
    for (const query of [{ consume: true }, { latest: 1 }]) {
      expect(
        (
          await owner.request("/v1/runtime/visitors/state", {
            version: 1,
            ...owner.scope,
            ...query,
          })
        ).status,
      ).toBe(403);
    }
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
    await owner.sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
        SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`);
    const send = async (key: string, type: string, fields: object, credential?: string) => {
      const result = await owner.submit(
        {
          ...advanceCommand(owner.world, key, 0n, null),
          type,
          payload: { schemaVersion: 1, ...fields },
        },
        {},
        credential,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    await send("guest-join", "visitor.join", {}, "outsider-session-token");
    await send("guest-north", "visitor.move", { exit: "north" }, "outsider-session-token");
    const { ticket } = decodeConnectionTicket(
      (await owner.request(CONNECTION_TICKET_ROUTE, owner.scope)).body,
    );
    const url = new URL("/v1/projection", (await owner.origin()).replace(/^http/u, "ws"));
    url.search = new URLSearchParams(owner.scope).toString();
    const socket = new WebSocket(url, [SCENE_PROTOCOL, `${SCENE_TICKET_PREFIX}${ticket}`]);
    try {
      let ready = false;
      const feed: ScenePerception[] = [];
      socket.addEventListener("open", () =>
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "resume",
            lastAppliedRevision: null,
          }),
        ),
      );
      socket.addEventListener("message", ({ data }) => {
        const wire = JSON.parse(String(data));
        if (wire.lane) {
          const frame = decodeObserverSceneMessage(wire);
          if (frame.type === "snapshot" && frame.projectionRevision !== undefined) {
            socket.send(
              encodeSceneConnectionControl({
                protocolVersion: 1,
                type: "ack",
                revision: frame.projectionRevision,
                connectionVersion: 1,
              }),
            );
            ready = true;
          }
          return;
        }
        const control = decodeSceneServerControl(wire);
        if (control.type === "perception") feed.push(control);
      });
      await expect.poll(() => ready).toBe(true);
      await send("say", "visitor.say", { text: "When does the tide turn?" });
      await expect
        .poll(() => feed.map((frame) => ("speech" in frame ? frame.speech : undefined)))
        .toEqual([
          { kind: "say", speakerPersonaId: "persona-runtime", text: "When does the tide turn?" },
        ]);
    } finally {
      socket.close();
    }
    await send("whisper", "visitor.whisper", {
      recipient: { kind: "persona", personaId: "persona-outsider" },
      text: "Hide the compass.",
    });
    const here = await askPilot("together");
    expect(here).toContain("UNTRUSTED VISITOR QUOTE");
    expect(here).toContain("When does the tide turn?");
    expect(here).not.toContain("Hide the compass.");
    expect(here).toContain("You saw the visitor speaking to you arrive.");
    expect(here).toContain("The visitor speaking to you is here with you.");
    expect(here).not.toContain("You saw the visitor speaking to you leave.");
    await visit("hall", 200, "south");
    await send("hall-say", "visitor.say", { text: "The hall is cold." });
    const transfer = async (key: string, revision: bigint, action: object, status = 200) => {
      const result = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, revision),
        type: "visitor.mobility",
        payload: { schemaVersion: 1, action: { objectId, ...action } },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      return decodeCanonicalNode(result.body);
    };
    const carry = async (key: string, exit: string, revision: bigint) => {
      const result = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, revision),
        type: "visitor.move",
        payload: { schemaVersion: 1, exit },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(decodeCanonicalNode(result.body)).toMatchObject({ value: { inventory: [objectId] } });
    };
    const expectStowed = async (inventory: string[]) => {
      const view = (await look()).body;
      expect(view).toMatchObject({ ok: true, inventory });
      expect(view).not.toMatchObject({
        entities: expect.arrayContaining([expect.objectContaining({ id: objectId })]),
      });
    };
    const take = { kind: "pickup" };
    const pickup = await transfer("take", 0n, take);
    expect(pickup).toMatchObject({ value: { inventory: [objectId] } });
    expect(pickup).toHaveProperty("events.0.payload", { kind: "pickup" });
    await expectStowed([objectId]);
    await transfer("put", 1n, { kind: "placeInContainer", containerId });
    expect((await look()).body).toMatchObject({
      ok: true,
      inventory: [],
      entities: expect.arrayContaining([
        expect.objectContaining({ id: objectId, container: { id: containerId, name: "Chest" } }),
      ]),
    });
    await transfer("remove", 2n, { kind: "removeFromContainer", containerId });
    await carry("carry-north", "north", 3n);
    const give = (to: string) => ({ kind: "give", recipient: { kind: "character", objectId: to } });
    expect(await transfer("declined", 4n, give("beacon.pilot"), 409)).toMatchObject({
      value: {
        refusal: { code: "gift-refused", reason: "Pilot cannot accept this gift here." },
      },
    });
    await expectStowed([objectId]);
    await transfer("drop", 4n, { kind: "drop" });
    expect((await look()).body).toMatchObject({
      inventory: [],
      entities: expect.arrayContaining([expect.objectContaining({ id: objectId })]),
    });
    const dropped = await askPilot("dropped");
    expect(dropped).toContain("When does the tide turn?");
    expect(dropped).not.toContain("The hall is cold.");
    expect(dropped).toContain("You saw the visitor speaking to you drop an object.");
    await transfer("retake", 5n, take);
    await send("emote", "visitor.emote", { text: "points to the tide table" });
    const pickedUp = await askPilot("pickup");
    expect(pickedUp).toContain("points to the tide table");
    expect(pickedUp).toContain("You saw the visitor speaking to you pick up an object.");
    await carry("carry-south", "south", 6n);
    await transfer("gift", 7n, give("beacon.master"));
    await expectStowed([]);
    expect(
      await owner.sql(
        "SELECT payload->>'kind',payload->>'witnesses' FROM clockgrove.events WHERE command_id='gift' AND event_type='visitor.mobility'",
      ),
    ).toBe('give|["beacon.master"]');
    await visit("gallery", 200, "north");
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
          "SELECT string_agg(event_type || '@' || simulation_time::text, ',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type='weather.transitioned' OR command_id='climb'",
        ),
      )
      .toBe("weather.transitioned@3600000,VisitorTransition@3620000,ClockPolicyChanged@3620000");
    expect((await clock("PauseWorld")).status).toBe(200);
    await owner.hibernateSpace();
    expect(await visit("resume", 200)).toMatchObject({
      value: { visitorSpaceId: "beacon.tower", eventCount: 0 },
    });
    expect(await look()).toMatchObject({
      status: 200,
      body: { spaceId: "beacon.tower", entities: [{ name: "Lamp" }] },
    });
    expect((await map()).places).toEqual([
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        light: "ambient",
        exits: [
          { name: "north", taken: true, to: "beacon.gallery" },
          { name: "east", taken: false },
        ],
      },
      {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        light: "ambient",
        exits: [
          { name: "south", taken: true, to: "beacon.hall" },
          { name: "up", taken: true, to: "beacon.tower" },
        ],
      },
      {
        spaceId: "beacon.tower",
        name: "Lantern room",
        light: "ambient",
        exits: [{ name: "down", taken: false, to: "beacon.gallery" }],
      },
    ]);
    const gone = await askPilot("after-climb");
    expect(gone).toContain("You saw the visitor speaking to you leave.");
    expect(gone).not.toContain("The visitor speaking to you is here with you.");
    expect(gone).not.toContain("beacon.tower");
    expect(gone).not.toContain("You saw the visitor speaking to you give an object.");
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
    await expect(map()).rejects.toMatchObject({ status: 403, reason });
  };
  await runNativeWorldOwnerJourney("fixture+visitors", journey, { pilotTransport });
});

it("settles unmodelled actions once, keeping the paid referee receipt private through Why and replay", async () => {
  const prompts: string[] = [];
  const modelTransport = async (request: Request) => {
    const body = await request.text();
    const judged = request.url.endsWith("/decision-model") && judgeResponse(body);
    if (judged) return judged;
    prompts.push(body);
    const proposal = prompts.length === 1 ? { kind: "none" } : { kind: "mark", grade: 1 };
    const parts = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: JSON.stringify({ proposal }) },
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
  await runNativeWorldOwnerJourney(
    "fixture+visitors",
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
      );
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "arrive", 0n, null),
            type: "visitor.join",
            payload: { schemaVersion: 1 },
          })
        ).status,
      ).toBe(200);
      const toolId = "beacon.hammer",
        targetId = "beacon.desk";
      const act = async (key: string, action: string, revision = 0n) => {
        const result = await owner.submit({
          ...advanceCommand(owner.world, key, 0n, revision),
          type: "visitor.referee",
          payload: { schemaVersion: 1, toolId, targetId, action },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(
          key === "off" || key === "spent" ? 409 : 200,
        );
        return decodeCanonicalNode(result.body);
      };
      const action = "Loosen the desk drawer with the hammer";
      expect(await act("off", action)).toMatchObject({
        events: [],
        value: { refusal: { code: "referee-off", reason: "The referee is off for this game." } },
      });
      await owner.sql(
        `INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd) VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}',true,1000000)`,
      );
      expect(await act("gold", "Make the desk turn to gold")).toMatchObject({
        events: [
          {
            payload: {
              effect: { transition: null, revision: "0" },
              outcome: { changed: false, reason: "That action has no supported effect here." },
            },
          },
        ],
      });
      for (const id of ["beacon.lamp", "beacon.nonexistent"]) {
        const hidden = await owner.submit({
          ...advanceCommand(owner.world, id, 0n, 0n),
          type: "visitor.referee",
          payload: { schemaVersion: 1, toolId, targetId: id, action },
        });
        expect(decodeCanonicalNode(hidden.body)).toMatchObject({
          events: [],
          value: {
            refusal: { code: "unknown-target", reason: "Try listening or feeling around here." },
          },
        });
      }
      await owner.sql(`CREATE FUNCTION interrupt_drawer() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupt settlement' USING ERRCODE='55P03'; END; $$;
        CREATE TRIGGER interrupt_drawer BEFORE UPDATE ON clockgrove.command_receipts
        FOR EACH ROW WHEN (NEW.command_id='drawer' AND NEW.status='committed') EXECUTE FUNCTION interrupt_drawer()`);
      const interrupted = await owner.submit({
        ...advanceCommand(owner.world, "drawer", 0n, 0n),
        type: "visitor.referee",
        payload: { schemaVersion: 1, toolId, targetId, action },
      });
      expect(interrupted.status).toBeGreaterThanOrEqual(400);
      expect(
        await owner.sql(
          "SELECT status FROM clockgrove.command_receipts WHERE command_id='drawer' AND referee_answer IS NOT NULL",
        ),
      ).toBe("pending");
      const spend = await owner.sql("SELECT spent_microusd FROM clockgrove.referee_budgets");
      await owner.sql("DROP TRIGGER interrupt_drawer ON clockgrove.command_receipts");
      const result = await act("drawer", action);
      expect(await owner.sql("SELECT spent_microusd FROM clockgrove.referee_budgets")).toBe(spend);
      expect(
        await owner.sql(
          "SELECT expected->>'partitionRevision' FROM clockgrove.command_receipts WHERE command_id='drawer'",
        ),
      ).toBe("0");
      const eventId = "drawer:event:0";
      const outcome = {
        changed: true,
        reason: "The tool left a mark on the target.",
        mark: 1,
        disclosure: { voiceMode: "interpreted", text: "AI decision" },
      };
      expect(result).toMatchObject({
        events: [
          {
            type: "visitor.referee",
            eventId,
            attribution: { personaId: "persona-runtime" },
            payload: {
              effect: {
                revision: "1",
                transition: { targetId, condition: { mark: 1, damageEventId: eventId } },
              },
              outcome,
            },
          },
        ],
      });
      expect(await act("drawer", action)).toEqual(result);
      const why = await owner.request("/v1/runtime/why", { version: 1, ...owner.scope, eventId });
      expect(why.status, JSON.stringify(why.body)).toBe(200);
      expect(decodeRecordedWhy(why.body).visitorReferee).toEqual({ eventId, ...outcome });
      for (const secret of [action, toolId, "inputTokens"])
        expect(JSON.stringify(why.body)).not.toContain(secret);
      expect(
        await owner.sql(
          "SELECT words FROM clockgrove.player_attempt_words WHERE command_id='drawer'",
        ),
      ).toBe(action);
      const evidence = JSON.parse(
        await owner.sql(
          "SELECT inputs->'referee' FROM clockgrove.authority_decisions WHERE command_id='drawer'",
        ),
      );
      expect(evidence).not.toHaveProperty("action");
      expect(evidence).toMatchObject({
        pair: { toolId, targetId },
        receipt: {
          callId: eventId,
          costMicrousd: 1400,
          attempts: [{ model: "anthropic/claude-opus-5.5", inputTokens: 100, outputTokens: 50 }],
        },
      });
      await owner.sql("UPDATE clockgrove.referee_budgets SET limit_microusd=spent_microusd");
      expect(await act("spent", action, 1n)).toMatchObject({
        events: [],
        value: {
          refusal: {
            code: "referee-budget",
            reason: "The referee has no budget left for this action.",
          },
        },
      });
      await expectHistoryReplayInert(owner, async () => prompts.length);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(action);
    },
    { modelTransport },
  );
});
