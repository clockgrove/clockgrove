import {
  assembleContext,
  CONTEXT_HISTORY_WINDOW_RANGE,
  CONTEXT_MANIFEST_MAX_ENTRIES,
  CONTEXT_TOKEN_BUDGET,
  type ConversationParticipant,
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
  PostgreSqlActorDocuments,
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
      expect(await store.claimTurn(participant, accepted.fiber!, "owner-a", 1)).toBeDefined();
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

      // Model the ordinary metadata and the separately authorized edition projection as two
      // finite store pages. The real selector combines them before the real manifest is inserted.
      const guideText = "Shelter in the den.";
      const candidatePage = (ordinaryCount: number) =>
        new PostgreSqlActorDocuments({
          query: async (statement) => {
            if (statement.includes("actor_context_candidates"))
              return {
                rows: Array.from({ length: ordinaryCount }, (_, i) => ({
                  document_id: `document-${i}`,
                  path: `skills/skill-${i}/SKILL.md`,
                  kind: "skill",
                  write_class: "governed",
                  session_id: null,
                  state: "archived",
                  version: 1,
                  source_hash: sourceHash("archived skill"),
                  byte_length: 14,
                  foreign_session: false,
                  scope: "actor",
                })),
              };
            expect(statement).toContain("shared_guide_context");
            return { rows: [{ document_id: "shared-guide", version: 1, content: guideText }] };
          },
        }).candidates(scope.tenantId, session.sessionId);
      const overflow = await candidatePage(MAX_ACTOR_DOCUMENTS);
      expect(overflow).toHaveLength(MAX_ACTOR_DOCUMENTS);
      const documents = await candidatePage(MAX_ACTOR_DOCUMENTS - 1);
      expect(documents).toHaveLength(MAX_ACTOR_DOCUMENTS);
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
          messages: Array.from({ length: inputRevision }, (_, i) => ({
            messageId: `message-${i + 1}`,
            sequence: i + 1,
            role: i % 2 === 0 ? ("caretaker" as const) : ("actor" as const),
          })),
          historyWindow: window,
          retrieved,
          vectorUnavailable: true,
        },
        async (source) =>
          source.source === "document"
            ? guideText
            : source.source === "message"
              ? `Line ${source.sequence}`
              : "Hello",
        async (memory) => memoryText(memory),
      );
      expect(assembled.entries).toContainEqual(
        expect.objectContaining({ source: "document", sourceId: "shared-guide", rule: null }),
      );
      expect(assembled.entries.length).toBe(CONTEXT_MANIFEST_MAX_ENTRIES);
      expect(CONTEXT_MANIFEST_MAX_ENTRIES).toBe(384);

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
