// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 0.7
// test-claim: Records the manifest of a turn assembled at every configured limit and refuses one
//   entry more
import {
  assembleContext,
  CONTEXT_HISTORY_WINDOW_RANGE,
  CONTEXT_MANIFEST_MAX_ENTRIES,
  CONTEXT_TOKEN_BUDGET,
  type ConversationParticipant,
  type DocumentCandidate,
  estimateTokens,
  type MemoryCandidate,
  RETRIEVAL_CANDIDATE_LIMIT,
  sourceHash,
} from "@clockgrove/application";
import {
  type ContextManifest,
  decodeBrowserScope,
  decodeOpaqueId,
  MAX_ACTOR_DOCUMENTS,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { connect, type DatabaseFixture } from "./world-fixture.js";

it("records the manifest of a turn assembled at every configured limit and refuses one entry more", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = async (query: string) =>
      (await psqlQuery(fixture.tools, fixture.environment, query)).trim();
    const client = connect(fixture.environment);
    const key = Buffer.alloc(32, 7).toString("base64url");
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({ version: 1, current: "fixture", keys: { fixture: key } }),
    );
    const artifacts = new PostgreSqlArtifactStore(client, { keyring });
    const store = new PostgreSqlConversationStore(client, artifacts, () => "bound-session");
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
    try {
      // A real turn gives the session, its participant and an agent run to copy.
      const session = await store.open(participant, {
        scope,
        actorId: decodeOpaqueId("actor", "ObjectId"),
        voiceMode: "cognitive",
      });
      const accepted = await store.acceptTurn(participant, {
        scope,
        sessionId: session.sessionId,
        messageId: "question",
        text: "Hello",
      });
      // A brought photo is deleted just after the prompt was stored: the claim erases that prompt
      // and reads the context again.
      const put = artifacts.put.bind(artifacts);
      const prompts: string[] = [];
      artifacts.put = async (...input) => {
        const stored = await put(...input);
        const { artifactId } = input[1];
        if (artifactId.includes(":prompt:") && prompts.push(artifactId) === 1)
          await sql(`INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id)
            VALUES ('tenant-a', 'world-a', 'brought.photo')`);
        return stored;
      };
      expect(await store.claimTurn(participant, accepted.fiber!, "owner-a", 1)).toBeDefined();
      expect(prompts).toHaveLength(2);
      expect(
        await sql(`SELECT string_agg(artifact_id, ' ') FROM clockgrove.artifact_references
          WHERE artifact_id LIKE '%:prompt:%' AND erased_at IS NULL`),
      ).toBe(prompts[1]);
      for (const runId of ["run-max", "run-over"])
        await sql(
          `INSERT INTO clockgrove.agent_runs (tenant_id, run_id, world_id, timeline_id,
             partition_id, space_id, session_id, actor_id, principal_id, persona_id, activation,
             input_message_id, root_run_id, model, prompt_version, input_revision, summary)
           SELECT tenant_id, '${runId}', world_id, timeline_id, partition_id, space_id, session_id,
                  actor_id, principal_id, persona_id, activation, '${runId}', '${runId}', model,
                  prompt_version, input_revision, 'Bound'
             FROM clockgrove.agent_runs WHERE input_message_id = 'question' LIMIT 1`,
        );

      // All 256 actor-visible archived skills remain separate document candidates.
      const documents: DocumentCandidate[] = Array.from(
        { length: MAX_ACTOR_DOCUMENTS },
        (_, i) => ({
          documentId: `document-${i}`,
          path: `skills/skill-${i}/SKILL.md`,
          kind: "skill",
          writeClass: "governed",
          sessionId: null,
          foreignSession: false,
          state: "archived",
          version: 1,
          sourceHash: sourceHash("archived skill"),
          tokens: estimateTokens("archived skill"),
        }),
      );
      const window = CONTEXT_HISTORY_WINDOW_RANGE[1];
      const memoryText = (memory: MemoryCandidate) => `Remembered ${memory.sourceId}`;
      const retrieved = (["actor", "space", "world"] as const).flatMap((scope) =>
        Array.from({ length: RETRIEVAL_CANDIDATE_LIMIT + 5 }, (_, i) => {
          const text = `Remembered belief-${i}`;
          const [hash, tokens] = [sourceHash(text), estimateTokens(text)];
          return {
            kind: "belief",
            scope,
            sourceId: `belief-${i}`,
            revision: 1,
            sourceHash: hash,
            tokens,
            score: 900 - i,
            relationship: 0,
          } as const;
        }),
      );
      const inputRevision = window + 6;
      const assembled = await assembleContext(
        {
          sessionId: session.sessionId,
          inputMessageId: "run-max",
          inputRevision,
          tokenBudget: CONTEXT_TOKEN_BUDGET,
          documents,
          personality: { actorId: "actor", communicationStyle: "warm" },
          messages: Array.from({ length: inputRevision }, (_, i) => ({
            messageId: `message-${i + 1}`,
            sequence: i + 1,
            role: i % 2 === 0 ? ("caretaker" as const) : ("actor" as const),
          })),
          historyWindow: window,
          retrieved,
          vectorUnavailable: true,
        },
        async (source) => (source.source === "message" ? `Line ${source.sequence}` : "Hello"),
        async (memory) => memoryText(memory),
      );
      expect(assembled.entries.length).toBe(CONTEXT_MANIFEST_MAX_ENTRIES);
      expect(CONTEXT_MANIFEST_MAX_ENTRIES).toBe(385);

      const manifests = new PostgreSqlContextManifests(client);
      const record = (runId: string, entries: ContextManifest["entries"]) =>
        withClientTransaction(client, { authorization: participant }, () =>
          manifests.record(scope, {
            runId,
            sessionId: session.sessionId,
            actorId: "actor",
            inputMessageId: runId,
            inputRevision,
            tokenBudget: assembled.tokenBudget,
            tokensUsed: assembled.tokensUsed,
            manifestHash: assembled.manifestHash,
            entries,
          }),
        );
      await record("run-max", assembled.entries);
      expect(
        await sql(
          "SELECT jsonb_array_length(entries) FROM clockgrove.context_manifests WHERE run_id = 'run-max'",
        ),
      ).toBe(String(CONTEXT_MANIFEST_MAX_ENTRIES));
      // The client keeps only the SQLSTATE; every other value is the accepted row's, so the check
      // violated (23514) is context_manifests_entries_check.
      await expect(
        record("run-over", [...assembled.entries, assembled.entries.at(-1)!]),
      ).rejects.toMatchObject({ code: "23514" });
      expect(
        await sql("SELECT count(*) FROM clockgrove.context_manifests WHERE run_id = 'run-over'"),
      ).toBe("0");
    } finally {
      await client.close();
    }
  });
}, 60000);
