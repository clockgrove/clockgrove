import type { ConversationParticipant } from "@clockgrove/application";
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
  SceneReferenceTurns,
  sceneReferenceDecider,
  sceneReferrer,
} from "../src/scene-reference.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";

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
    const admit = async () => ({ admitted: true as const });
    const text = "Bring me the old tree's fruit";
    const menu = [
      { objectId: "porch", label: "Porch" },
      { objectId: "cedar", label: "" },
    ];
    // One model step's perception, as the owner's `perceive` hook asks its referrer.
    const perceive = (owner: SceneReferenceTurns) =>
      owner.referrer("scene-session", text, (turnAdmit) =>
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

    // Owner a's model step decides, meters the call, and records the picks with the turn.
    const ownerA = new SceneReferenceTurns(stores);
    ownerA.remember(participant, fiber, text, admit);
    const decided = await perceive(ownerA);
    expect(decided.picks).toEqual(["cedar"]);
    expect(decided.usage?.calls).toBe(1);
    expect(await perceive(ownerA)).toEqual({ picks: ["cedar"] });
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
        ownerB.remember(member, current, input.input, admit);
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
    // An overtaken holder's record changes nothing.
    expect(await store.recordTurnSceneReference(participant, fiber, ["porch"])).toEqual(["cedar"]);
  });
});
