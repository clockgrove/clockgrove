// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.1
// test-claim: A talk turn's scene.reference picks are stored with its fiber, so an owner rebuilt
//   between the tool call and the next model step reuses them: one decision per turn.
import type { ConversationParticipant, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { ScriptedDecider } from "@clockgrove/model-gateway";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { TurnFibers } from "../src/actor-agent.js";
import type { SceneReference } from "../src/actor-model.js";
import type { ConversationStores } from "../src/conversations.js";
import {
  SCENE_REFERENCE_CEILING_MICROUSD,
  SCENE_REFERENCE_MODEL,
  SceneReferenceTurns,
  sceneReferenceDecider,
  sceneReferrer,
} from "../src/scene-reference.js";
import { type AdmissionAnswer, admitSpend } from "../src/usage-admission.js";
import { connect, type DatabaseFixture, truthOf } from "./world-fixture.js";

it("keeps a turn's one scene.reference decision when its owner is rebuilt between the tool call and the next model step", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const client = connect(fixture.environment);
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const store = new PostgreSqlConversationStore(
      client,
      new PostgreSqlArtifactStore(client, { keyring }),
      () => "scene-session",
    );
    const stores: ConversationStores = async (operation) => operation(store);
    const scope = decodeBrowserScope({
      tenantId: "tenant-a",
      worldId: "world-a",
      timelineId: "timeline-a",
      spaceId: "space-a",
    });
    const participant: ConversationParticipant = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    // A second decision would pick the porch: a turn that decided twice shows it.
    const scripted = new ScriptedDecider({
      "vercel-ai-gateway/perplexity/pplx-decider-v1.3": ["cedar", "porch"].map((label) => ({
        kind: "answer" as const,
        answer: { type: "choice" as const, label, confidence: 0.9 },
      })),
    });
    // The decision's own `scene_reference` admission, as the runtime asks it before the call.
    const admitIn =
      (own: ConversationStores, current: () => TurnFiber) => (): Promise<AdmissionAnswer> =>
        admitSpend(
          own,
          fetch,
          undefined,
          participant,
          current(),
          "model_call",
          SCENE_REFERENCE_MODEL,
          "scene_reference",
        );
    const sent = {
      status: "succeeded" as const,
      calls: 1,
      inputTokens: 10,
      outputTokens: 1,
      costMicrousd: 100,
    };
    const text = "Bring me the old tree's fruit";
    const menu = [
      { objectId: "porch", label: "Porch" },
      { objectId: "cedar", label: "" },
    ];
    // One model step's perception, as the owner's `perceive` hook asks its referrer.
    const perceive = (owner: SceneReferenceTurns, session = "scene-session") =>
      owner.referrer(session, text, (turnAdmit) =>
        sceneReferrer(
          sceneReferenceDecider(
            {},
            scope,
            { actorId: "actor" },
            async () => {},
            turnAdmit,
            scripted,
          )!,
        ),
      )!(menu, text);
    const request = { scope, sessionId: "scene-session", messageId: "fruit" };
    await store.open(participant, {
      scope,
      actorId: decodeOpaqueId("actor", "ObjectId"),
      voiceMode: "cognitive",
    });
    const accepted = await store.acceptTurn(participant, { ...request, text });
    let fiber = (await store.claimTurn(participant, accepted.fiber!, "owner-a", 1))!;
    fiber = (await store.assembleTurn(participant, fiber))!;
    fiber = (await store.advanceTurn(participant, fiber, "model_running"))!;

    // Owner a's model step claims the decision, makes it and records its picks and its own usage
    // event with the turn.
    const ownerA = new SceneReferenceTurns(stores);
    ownerA.remember(
      participant,
      fiber,
      text,
      admitIn(stores, () => fiber),
    );
    expect(await perceive(ownerA)).toEqual({ picks: ["cedar"] });
    expect(await perceive(ownerA)).toEqual({ picks: ["cedar"] });
    expect(await store.readTurnSceneReference(participant, fiber)).toEqual({
      picks: ["cedar"],
      claimed: true,
    });
    const truth = truthOf(fixture);
    expect(
      await truth(`SELECT string_agg(source || ':' || (quantities->>'calls'), ',')
        FROM clockgrove.usage_events WHERE session_id = 'scene-session'`),
    ).toBe("scene_reference:1");
    fiber = (await store.answerTurn(participant, fiber, {
      text: "Fetching it",
      command: { capability: "fixture.fetch", input: {} },
    }))!;
    fiber = (await store.waitForTool(participant, fiber, {
      callId: "fruit:call",
      effectId: "fruit:effect",
      capability: "fixture.fetch",
    }))!;

    // Owner a is evicted during the tool wait; a rebuilt owner b runs the tool and the next step.
    const ownerB = new SceneReferenceTurns(stores);
    let resumed: SceneReference | undefined;
    await new TurnFibers({
      holder: "owner-b",
      actorId: "actor",
      stores,
      beforeModel: async (member, current, input) => {
        ownerB.remember(
          member,
          current,
          input.input,
          admitIn(stores, () => current),
        );
        return undefined;
      },
      respond: async () => {
        resumed = await perceive(ownerB);
        return { text: "Here is the fruit [tool:fruit:call]" };
      },
      research: {
        policy: {
          maxCalls: 3,
          maxModelSteps: 4,
          maxCostMicrousd: 250000,
          modelStepReserveMicrousd: 50000,
        },
        executeTool: async (_member, _current, _proposal, call) => ({
          ...call,
          status: "succeeded",
          code: "ok",
          text: "Fetched",
          costMicrousd: 0,
        }),
      },
      capabilityRevision: () => 1,
      checkpointed: async () => {},
      durable: async (_fiber, _member, run) => run(),
    }).activate(participant, fiber);
    expect((await store.turnStatus(participant, request)).phase).toBe("completed");
    // The stored picks, read back with no call and nothing to meter: one decision for the turn.
    expect(resumed).toEqual({ picks: ["cedar"] });
    expect(scripted.calls.length).toBe(1);
    // An overtaken holder's record changes nothing, and meters nothing more.
    expect(await store.recordTurnSceneReference(participant, fiber, ["porch"], sent)).toEqual([
      "cedar",
    ]);
    expect(
      await truth(`SELECT count(*) FROM clockgrove.usage_events
        WHERE session_id = 'scene-session' AND source = 'scene_reference'`),
    ).toBe("1");

    // A turn in model_running on its own session, as each case below starts one.
    const started = async (sessionId: string) => {
      const own = new PostgreSqlConversationStore(
        client,
        new PostgreSqlArtifactStore(client, { keyring }),
        () => sessionId,
      );
      await own.open(participant, {
        scope,
        actorId: decodeOpaqueId("actor", "ObjectId"),
        voiceMode: "cognitive",
      });
      const turn = await own.acceptTurn(participant, { scope, sessionId, messageId: "m", text });
      let current = (await own.claimTurn(participant, turn.fiber!, "owner-c", 1))!;
      current = (await own.assembleTurn(participant, current))!;
      current = (await own.advanceTurn(participant, current, "model_running"))!;
      const ownStores: ConversationStores = async (operation) => operation(own);
      return { own, ownStores, current, admit: admitIn(ownStores, () => current) };
    };
    const reserved = (sessionId: string) =>
      truth(`SELECT research_reserved_microusd - research_released_microusd
        FROM clockgrove.conversation_turn_fibers WHERE session_id = '${sessionId}'`);

    // A research turn whose cost cap cannot fund the decision's ceiling sends no call.
    const poor = await started("scene-poor");
    const poorOwner = new SceneReferenceTurns(poor.ownStores);
    poorOwner.remember(
      participant,
      poor.current,
      text,
      poor.admit,
      SCENE_REFERENCE_CEILING_MICROUSD - 1,
    );
    expect(await perceive(poorOwner, "scene-poor")).toEqual({ picks: [] });
    expect(scripted.calls.length).toBe(1);
    expect(await reserved("scene-poor")).toBe("0");

    // A funded research turn reserves the ceiling before the call and settles its known cost after.
    const scriptedCost = new ScriptedDecider({
      "vercel-ai-gateway/perplexity/pplx-decider-v1.3": [
        {
          kind: "answer" as const,
          answer: { type: "choice" as const, label: "cedar", confidence: 0.9 },
          costUsd: 0.0002,
        },
      ],
    });
    const funded = await started("scene-funded");
    const fundedOwner = new SceneReferenceTurns(funded.ownStores);
    fundedOwner.remember(participant, funded.current, text, funded.admit, 250_000);
    let heldBeforeCall: string | undefined;
    expect(
      await fundedOwner.referrer("scene-funded", text, (turnAdmit) =>
        sceneReferrer(
          sceneReferenceDecider(
            {},
            scope,
            { actorId: "actor" },
            async () => {},
            async () => {
              heldBeforeCall = await reserved("scene-funded");
              return turnAdmit();
            },
            scriptedCost,
          )!,
        ),
      )!(menu, text),
    ).toEqual({ picks: ["cedar"] });
    expect(heldBeforeCall).toBe(String(SCENE_REFERENCE_CEILING_MICROUSD));
    expect(await reserved("scene-funded")).toBe("200");
    expect(
      await truth(`SELECT research_known_cost_microusd FROM clockgrove.conversation_turn_fibers
        WHERE session_id = 'scene-funded'`),
    ).toBe("200");

    // A storage failure reading the turn's decision is not an undecided turn: no call is sent.
    const failing = await started("scene-failing");
    const unreadable = new Proxy(failing.own, {
      get(target, key) {
        if (key === "readTurnSceneReference")
          return async () => {
            throw new Error("connection reset");
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingOwner = new SceneReferenceTurns(async (operation) => operation(unreadable));
    failingOwner.remember(participant, failing.current, text, failing.admit);
    expect(await perceive(failingOwner, "scene-failing")).toEqual({ picks: [] });
    expect(scripted.calls.length).toBe(1);

    // An owner lost after its claim, before any record: a rebuilt owner keeps the physical order
    // rather than send a second call, and no unrecorded pick steers the turn.
    expect(
      await failing.own.claimTurnSceneReference(participant, failing.current, {
        reserveMicrousd: SCENE_REFERENCE_CEILING_MICROUSD,
        resource: SCENE_REFERENCE_MODEL,
      }),
    ).toBe("claimed");
    const rebuilt = new SceneReferenceTurns(failing.ownStores);
    rebuilt.remember(participant, failing.current, text, failing.admit);
    expect(await perceive(rebuilt, "scene-failing")).toEqual({ picks: [] });
    expect(scripted.calls.length).toBe(1);

    const reservations = (sessionId: string) =>
      truth(`SELECT count(*) FROM clockgrove.usage_reservations
        WHERE session_id = '${sessionId}' AND source = 'scene_reference'`);
    const metered = (sessionId: string) =>
      truth(`SELECT string_agg(status || ':' || coalesce(quantities->>'calls', 'unknown') || ':'
          || coalesce(quantities->>'inputTokens', 'unknown') || ':' || coalesce(run_id, 'none'), ',')
        FROM clockgrove.usage_events WHERE session_id = '${sessionId}' AND source = 'scene_reference'`);

    // A decision refused after its admission reserved (the hook's refusal) sends no call and settles
    // its reservation with zero quantities, so the reply's admission does not count it.
    const hooked = await started("scene-hooked");
    const hookedOwner = new SceneReferenceTurns(hooked.ownStores);
    hookedOwner.remember(participant, hooked.current, text, async () => {
      expect(await hooked.admit()).toEqual({ admitted: true });
      expect(await reservations("scene-hooked")).toBe("1");
      return { admitted: false, cause: "usage_admission_refused:lapsed" };
    });
    expect(await perceive(hookedOwner, "scene-hooked")).toEqual({ picks: [] });
    expect(scripted.calls.length).toBe(1);
    expect(await reservations("scene-hooked")).toBe("0");
    expect((await metered("scene-hooked"))?.startsWith("failed:0:0:")).toBe(true);

    // A provider answer whose record fails is no lost spend: its reservation stays held while its turn
    // is open, and the turn ends metering one call of unknown tokens.
    const lost = await started("scene-lost");
    const unrecordable = new Proxy(lost.own, {
      get(target, key) {
        if (key === "recordTurnSceneReference")
          return async () => {
            throw new Error("connection reset");
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const lostOwner = new SceneReferenceTurns(async (operation) => operation(unrecordable));
    lostOwner.remember(participant, lost.current, text, lost.admit);
    const lostScripted = new ScriptedDecider({
      "vercel-ai-gateway/perplexity/pplx-decider-v1.3": [
        { kind: "answer", answer: { type: "choice", label: "cedar", confidence: 0.9 } },
      ],
    });
    expect(
      await lostOwner.referrer("scene-lost", text, (turnAdmit) =>
        sceneReferrer(
          sceneReferenceDecider(
            {},
            scope,
            { actorId: "actor" },
            async () => {},
            turnAdmit,
            lostScripted,
          )!,
        ),
      )!(menu, text),
    ).toEqual({ picks: [] });
    expect(lostScripted.calls.length).toBe(1);
    expect(await metered("scene-lost")).toBe("");
    expect(await reservations("scene-lost")).toBe("1");
    // The session takes no next turn (and so no next decision) until this one ends.
    await expect(
      lost.own.acceptTurn(participant, { scope, sessionId: "scene-lost", messageId: "m2", text }),
    ).rejects.toThrow("conversation_busy");
    const lostRun = lost.current.runId;
    await lost.own.endTurn(participant, lost.current, "failed", "model_unavailable");
    expect(await metered("scene-lost")).toBe(`unsettled:1:unknown:${lostRun}`);
    expect(await reservations("scene-lost")).toBe("0");

    // A lease overtaken by another owner's claim settles the call it sent under its own dispatch,
    // and writes no picks or cost into the successor's turn.
    const overtaken = await started("scene-overtaken");
    expect(await overtaken.admit()).toEqual({ admitted: true });
    expect(
      await overtaken.own.claimTurnSceneReference(participant, overtaken.current, {
        maxCostMicrousd: 250_000,
        reserveMicrousd: SCENE_REFERENCE_CEILING_MICROUSD,
        resource: SCENE_REFERENCE_MODEL,
      }),
    ).toBe("claimed");
    const successor = (await overtaken.own.claimTurn(
      participant,
      overtaken.current,
      "owner-d",
      1,
    ))!;
    expect(successor.leaseEpoch).toBeGreaterThan(overtaken.current.leaseEpoch);
    const counters = () =>
      truth(`SELECT research_reserved_microusd || ':' || research_released_microusd || ':'
          || research_known_cost_microusd || ':' || scene_reference_settled
        FROM clockgrove.conversation_turn_fibers WHERE session_id = 'scene-overtaken'`);
    expect(await counters()).toBe(`${SCENE_REFERENCE_CEILING_MICROUSD}:0:0:false`);
    expect(
      await overtaken.own.recordTurnSceneReference(participant, overtaken.current, ["cedar"], sent),
    ).toEqual([]);
    expect(await overtaken.own.readTurnSceneReference(participant, successor)).toEqual({
      claimed: true,
    });
    expect(await counters()).toBe(`${SCENE_REFERENCE_CEILING_MICROUSD}:0:0:true`);
    expect(await metered("scene-overtaken")).toBe(
      `succeeded:1:10:${overtaken.current.runId ?? "none"}`,
    );

    // Settlement is bound to the admitted decision: a call reported without its admission is
    // refused, and a claim meters one call at most, its quantities bounded as a shadow's are.
    const unadmitted = await started("scene-unadmitted");
    expect(
      await unadmitted.own.claimTurnSceneReference(participant, unadmitted.current, {
        reserveMicrousd: SCENE_REFERENCE_CEILING_MICROUSD,
        resource: SCENE_REFERENCE_MODEL,
      }),
    ).toBe("claimed");
    await expect(
      unadmitted.own.recordTurnSceneReference(participant, unadmitted.current, ["cedar"], {
        ...sent,
        calls: 200,
      }),
    ).rejects.toThrow();
    // Tokens are usage too: zero calls reporting tokens without the admission is refused.
    await expect(
      unadmitted.own.recordTurnSceneReference(participant, unadmitted.current, ["cedar"], {
        ...sent,
        calls: 0,
      }),
    ).rejects.toThrow();
    // So is a cost: no call and no tokens, but a positive cost, without the admission is refused.
    await expect(
      unadmitted.own.recordTurnSceneReference(participant, unadmitted.current, ["cedar"], {
        ...sent,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).rejects.toThrow();
    expect(await metered("scene-unadmitted")).toBe("");
    expect(await unadmitted.admit()).toEqual({ admitted: true });
    await unadmitted.own.recordTurnSceneReference(participant, unadmitted.current, ["cedar"], {
      ...sent,
      calls: 200,
    });
    expect((await metered("scene-unadmitted"))?.startsWith("succeeded:unknown:10:")).toBe(true);
  });
});
