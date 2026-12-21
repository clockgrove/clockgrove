import type { ConversationParticipant, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  ScriptedDecider,
  type ScriptedDecisionStep,
  ScriptedEmbeddingAdapter,
} from "@clockgrove/model-gateway";
import {
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  PostgreSqlCognitiveEmbeddings,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local database fixture.
import { applyMigrations, applySqlFile, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { recallDecider } from "../src/memory-recall.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";

const ROUTE = "vercel-ai-gateway/perplexity/pplx-decider-v1.3";
const choose = (label: string, answers: Record<string, boolean> = {}): ScriptedDecisionStep => ({
  kind: "answer",
  answer: { type: "choice", label, confidence: 0.9 },
  answers: Object.fromEntries(
    Object.entries(answers).map(([key, value]) => [
      key,
      { type: "boolean", label: value ? "true" : "false", confidence: 0.9 } as const,
    ]),
  ),
});

it("recalls actor memories by meaning and exact names, deciding only when they overflow", {
  timeout: 60_000,
}, async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    for (const file of [
      "tests/database/seed.sql",
      "tests/database/journal-fixture.sql",
      "tests/evals/vector/fixture.sql",
    ])
      await applySqlFile(fixture.tools, fixture.environment, file);
    const client = connect(fixture.environment);
    const accounting = connect(fixture.environment);
    const participant: ConversationParticipant = {
      tenantId: decodeOpaqueId("tenant-a", "TenantId"),
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
      privacyCeiling: { version: 1, allowedCategories: ["conversation", "private_cognition"] },
    };
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const artifacts = new PostgreSqlArtifactStore(client, { keyring });
    // Hand-recorded vectors: one axis per memory; a question leans belief, episode, branch episode.
    const adapter = new ScriptedEmbeddingAdapter("scripted/recall-axes-v1", (text) => {
      const vector = Array<number>(1536).fill(0);
      if (text.startsWith("belief")) vector[0] = 1;
      else if (text.includes("memory-x-branch")) vector[2] = 1;
      else if (text.startsWith("episode")) vector[1] = 1;
      else [vector[0], vector[1], vector[2]] = [3, 2, 1];
      return vector;
    });
    const route = { ...adapter.route, embed: adapter.embed.bind(adapter) };
    const embed = (text: string) => adapter.embed({ text, signal: new AbortController().signal });
    try {
      const worldReader = {
        ...participant,
        principalId: decodeOpaqueId("system:world:world-a", "PrincipalId"),
      };
      const projection = new PostgreSqlCognitiveEmbeddings(client);
      for (const item of await projection.pending(
        worldReader,
        "world-a",
        route.alias,
        route.version,
      ))
        await projection.index(worldReader, item, route, new AbortController().signal);
      const scope = decodeBrowserScope({
        tenantId: "tenant-a",
        worldId: "world-a",
        timelineId: "branch-1",
        spaceId: "space-a",
      });
      const featureConnect = async (operation: (c: typeof accounting) => Promise<void>) =>
        operation(accounting);
      const store = (
        budget: number | undefined,
        steps?: readonly ScriptedDecisionStep[],
        embeds = true,
      ) => {
        const decider = new ScriptedDecider({ [ROUTE]: steps ?? [] });
        const conversations = new PostgreSqlConversationStore(
          client,
          artifacts,
          undefined,
          undefined,
          budget,
          undefined,
          undefined,
          embeds ? embed : undefined,
          undefined,
          undefined,
          undefined,
          (fiber: TurnFiber) =>
            recallDecider({}, fiber, featureConnect, steps === undefined ? undefined : decider),
        );
        return { conversations, decider };
      };
      let turns = 0;
      const turn = async ({ conversations }: ReturnType<typeof store>, text: string) => {
        const messageId = `recall-${++turns}`;
        const accepted = await conversations.acceptTurn(participant, {
          scope,
          sessionId: "session-m1",
          messageId,
          text,
        });
        let fiber = (await conversations.claimTurn(participant, accepted.fiber!, "owner", 1))!;
        const found = await withClientTransaction(client, { authorization: participant }, () =>
          new PostgreSqlContextManifests(client).find(scope, { runId: fiber.runId! }),
        );
        const manifest = found!.manifest;
        expect(await conversations.reassemble(participant, scope, manifest)).toBe(
          manifest.manifestHash,
        );
        fiber = (await conversations.assembleTurn(participant, fiber))!;
        fiber = (await conversations.advanceTurn(participant, fiber, "model_running"))!;
        fiber = (await conversations.answerTurn(participant, fiber, {
          text: "Noted.",
          usage: { inputTokens: null, outputTokens: null, costMicrousd: null },
        }))!;
        await conversations.endTurn(
          participant,
          (await conversations.commitTurn(participant, fiber))!,
          "completed",
        );
        return {
          messageId,
          runId: manifest.runId,
          markers: manifest.entries
            .filter((entry) => entry.source === "retrieval" && entry.rule !== "scope_empty")
            .map(({ sourceId, rule }) => [sourceId, rule]),
          memories: manifest.entries
            .filter((entry) => entry.rank)
            .map(({ sourceId, rule }) => [sourceId, rule]),
        };
      };

      // (a) "hungry?" shares no word with any memory: all three are admitted by distance, no call.
      const roomy = store(undefined, []);
      expect(await turn(roomy, "hungry?")).toMatchObject({
        markers: [],
        memories: [
          ["belief-x", null],
          ["episode-x", null],
          ["memory-x-branch", null],
        ],
      });
      // (f) A word naming a belief's subject admits it exactly, first, before the nearer episode.
      const exact = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client, embed).retrieve(
          "tenant-a",
          "session-m1",
          "snack-dish?",
          (items) => items,
        ),
      );
      if (exact === "unavailable") throw new Error("retrieval unavailable");
      expect(exact.candidates.map(({ sourceId, exact }) => [sourceId, exact])).toEqual([
        ["belief-x", true],
        ["episode-x", undefined],
        ["memory-x-branch", undefined],
      ]);
      expect(roomy.decider.calls).toHaveLength(0);

      // (b) With a small budget the three overflow: one call picks the episode.
      const BUDGET = 28;
      const decided = store(BUDGET, [choose("m2", { m1: false, m2: true, m3: false })]);
      const picked = await turn(decided, "hungry?");
      expect(picked).toMatchObject({
        markers: [[`session-m1:${picked.messageId}:recall`, "recall_decided"]],
        memories: [
          ["belief-x", "recall_not_chosen"],
          ["episode-x", null],
          ["memory-x-branch", "recall_not_chosen"],
        ],
      });
      // The reassembly inside `turn` made no further call, and the call is booked to the turn's run.
      expect(decided.decider.calls).toHaveLength(1);
      const booked = await withClientTransaction(
        accounting,
        {
          authorization: {
            ...participant,
            principalId: decodeOpaqueId("system:world:world-a", "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
          },
        },
        () =>
          accounting.query(
            "SELECT run_id, call_id FROM clockgrove.feature_model_calls WHERE call_id LIKE $1",
            [`%${picked.messageId}:recall`],
          ),
      );
      expect(booked.rows.map((row) => (row as { run_id: string }).run_id)).toEqual([picked.runId]);
      expect(
        Object.keys((decided.decider.calls[0]!.question as { options: object }).options),
      ).toEqual(["m1", "m2", "m3"]);

      // (c, d) An off-menu label, a failed call, a spent script and no decider all fall back to
      // the lexical search, which finds only the belief that "holds".
      const fallback = {
        markers: [["recall", "recall_decision_unavailable"]],
        memories: [["belief-x", null]],
      };
      // An extra answer naming a key off the menu refuses the whole pick too.
      for (const steps of [
        [choose("m9")],
        [choose("m1", { m1: true, m2: false, m3: false, m9: true })],
        [{ kind: "http", status: 503 } as const],
        [],
        undefined,
      ])
        expect(await turn(store(BUDGET, steps), "what holds?")).toMatchObject(fallback);

      // (e) No embedding route: lexical, marked vector_unavailable, and no decision.
      const lexical = store(BUDGET, [choose("m1")], false);
      expect(await turn(lexical, "what holds?")).toMatchObject({
        markers: [["vector", "vector_unavailable"]],
        memories: [["belief-x", null]],
      });
      expect(lexical.decider.calls).toHaveLength(0);
      // A question sharing no word with any memory still records why it had no meaning search.
      expect(await turn(lexical, "hungry?")).toMatchObject({
        markers: [["vector", "vector_unavailable"]],
        memories: [],
      });
      // Exact names are resolved without an embedding route.
      const routeless = await withClientTransaction(client, { authorization: participant }, () =>
        new PostgreSqlActorDocuments(client).retrieve(
          "tenant-a",
          "session-m1",
          "snack-dish?",
          (items) => items,
        ),
      );
      if (routeless === "unavailable") throw new Error("retrieval unavailable");
      expect(routeless.vectorUnavailable).toBe(true);
      expect(routeless.candidates.find(({ sourceId }) => sourceId === "belief-x")?.exact).toBe(
        true,
      );

      // A recovered turn whose answer was checkpointed reuses its recorded recall decision and
      // asks no second one.
      const resumed = store(BUDGET, [choose("m2", { m1: false, m2: true, m3: false })]);
      const accepted = await resumed.conversations.acceptTurn(participant, {
        scope,
        sessionId: "session-m1",
        messageId: `recall-${++turns}`,
        text: "hungry?",
      });
      let first = (await resumed.conversations.claimTurn(participant, accepted.fiber!, "a", 1))!;
      first = (await resumed.conversations.assembleTurn(participant, first))!;
      first = (await resumed.conversations.advanceTurn(participant, first, "model_running"))!;
      first = (await resumed.conversations.answerTurn(participant, first, {
        text: "Noted.",
        usage: { inputTokens: null, outputTokens: null, costMicrousd: null },
      }))!;
      const second = (await resumed.conversations.claimTurn(participant, first, "b", 1))!;
      expect(second.runId).not.toBe(first.runId);
      expect(resumed.decider.calls).toHaveLength(1);
      const entries = async (runId: string) =>
        (await withClientTransaction(client, { authorization: participant }, () =>
          new PostgreSqlContextManifests(client).find(scope, { runId }),
        ))!.manifest.entries;
      expect(await entries(second.runId!)).toEqual(await entries(first.runId!));
    } finally {
      await client.close();
      await accounting.close();
    }
  });
});
