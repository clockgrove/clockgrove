// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Validates durable policy proposal authorization, exact action, actor, retry identity
//   and private decision writer
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ArtifactConflictError,
  canonicalBytes,
  decodeCanonicalNode,
  executeWorldCommand,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  compileSkillPolicy,
  evaluateBoundPolicy,
  freezeCompiledPolicyInputs,
} from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  PostgreSqlPlaceJournal,
  PostgreSqlRunRecorder,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error repository-local JavaScript fixture
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("authorizes only the recorded actor policy proposal and journals its private citation once", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-policy");
    // A partition's private rows are read by members of its space (issue 1236).
    await truthOf(
      fixture,
    )(`INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id,
        space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
      SELECT tenant_id, world_id, timeline_id, space_id, 'principal-policy', 'member-' || space_id,
        'persona-policy', '{}', '{}', '{"version":1,"allowedCategories":["private_cognition"]}',
        now() - interval '1 minute' FROM clockgrove.timeline_partitions`);
    const authorization = {
      ...provisioned.authorization,
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["public_scene", "conversation", "private_cognition"],
      }),
    };
    const scope = decodeBrowserScope({
      ...provisioned.partition.target,
      spaceId: provisioned.partition.route.spaceId,
    });
    const participant = {
      ...authorization,
      personaId: decodeOpaqueId("persona-policy", "WorldPersonaId"),
    };
    const content = readFileSync(
      new URL(
        "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
        import.meta.url,
      ),
      "utf8",
    );
    const compiled = compileSkillPolicy(
      {
        documentId: "policy-test",
        version: 1,
        state: "active",
        path: "skills/snack-dish/SKILL.md",
        content,
        sourceHash: createHash("sha256").update(content).digest("hex"),
      },
      ["perception.list"],
    );
    if (compiled.status !== "compiled") throw new Error(compiled.code);
    const evidence = evaluateBoundPolicy(
      compiled,
      {
        bindingId: "binding-test",
        adoptionOrdinal: 1,
        artifactHash: compiled.artifactHash,
        status: "active",
      },
      freezeCompiledPolicyInputs({ appetite: 9000, visible: true, familiar: 9000 }),
    );
    if (evidence.outcome.status !== "evaluated") throw new Error("evaluated expected");
    await withClient(fixture.environment, async (client) => {
      const keyring = await WebCryptoKeyring.fromJson(
        JSON.stringify({
          version: 1,
          current: "test",
          keys: { test: Buffer.alloc(32, 7).toString("base64url") },
        }),
      );
      const artifacts = new PostgreSqlArtifactStore(client, { keyring });
      const session = await new PostgreSqlConversationStore(client, artifacts).open(participant, {
        scope,
        actorId: decodeOpaqueId("fixture.keeper", "ObjectId"),
        voiceMode: "cognitive",
      });
      const t = authorization.tenantId;
      await truthOf(fixture)(`INSERT INTO clockgrove.agent_runs
        (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        VALUES ('${t}','run-policy','${scope.worldId}','${scope.timelineId}',
          '${provisioned.partition.route.partitionId}','${scope.spaceId}','${session.sessionId}',
          'fixture.keeper','principal-policy','persona-policy','conversation_message','wake-policy',
          'run-policy','deterministic-policy','policy-test',0,'Policy proposal test')`);
      const artifactId = decodeOpaqueId("policy-proposal-evidence", "ArtifactId");
      await artifacts.put(authorization, {
        ...scope,
        partitionId: provisioned.partition.route.partitionId,
        artifactId,
        privacyClass: "private_cognition",
        retentionClass: "durable",
        mediaType: "application/json",
        bytes: canonicalBytes(evidence),
      });
      const alternate = evaluateBoundPolicy(
        compiled,
        evidence.binding,
        freezeCompiledPolicyInputs({ appetite: 5500, visible: true, familiar: 9000 }),
      );
      expect(alternate.outcome).toMatchObject({ status: "evaluated", proposal: { kind: "stay" } });
      const recorder = new PostgreSqlRunRecorder(client);
      const record = (wake: string, evaluation = evidence) =>
        recorder.recordBoundPolicyEvaluation(
          artifacts,
          authorization,
          { ...scope, partitionId: provisioned.partition.route.partitionId, artifactId },
          session.sessionId,
          "run-policy",
          wake,
          evaluation,
        );
      await expect(record("alternate", alternate)).rejects.toBeInstanceOf(ArtifactConflictError);
      const evaluations = [];
      for (const wake of ["covered", "tampered", "wrong-actor"])
        evaluations.push(await record(wake));
      expect(await record("covered", alternate)).toEqual(evaluations[0]);
      const owner = new PostgreSqlCommandOwner(client);
      const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
      const ports = {
        journal,
        behavior: provisioned.behavior,
      };
      const commands = new Map<string, ReturnType<typeof advanceCommand>>();
      const run = async (
        evaluationId: string,
        proposal = evidence.outcome.status === "evaluated"
          ? evidence.outcome.proposal
          : { kind: "stay" as const },
        actor = "fixture.keeper",
        overrideId?: string,
      ) => {
        const { revision } = (await owner.reader.hydrate(authorization, scope)).document.state;
        const id = overrideId ?? evaluationId.replace("policy-evaluation:", "policy-command:");
        const base = advanceCommand(world, id, 0n, revision);
        const command = {
          ...base,
          type: "actor.policy-propose",
          attribution: { ...base.attribution, effectiveActorId: actor },
          payload: { schemaVersion: 1, evaluationId, proposal },
        };
        const retained = commands.get(id) ?? command;
        commands.set(id, retained);
        return executeWorldCommand(
          commandRequest({ ...provisioned, authorization }, retained),
          ports,
        );
      };
      for (const [index, payload] of [
        null,
        { schemaVersion: 1, evaluationId: evaluations[0]!.evaluationId },
      ].entries()) {
        const revision = (await owner.reader.hydrate(authorization, scope)).document.state.revision;
        const malformed = {
          ...advanceCommand(world, `malformed-policy-${index}`, 0n, revision),
          type: "actor.policy-propose",
          payload,
        };
        expect(
          (
            await executeWorldCommand(
              commandRequest({ ...provisioned, authorization }, malformed),
              ports,
            )
          ).outcome,
        ).toBe("rejected");
      }
      const id = evaluations[0]!.evaluationId;
      expect((await run(id)).outcome).toBe("committed");
      expect((await run(id)).outcome).toBe("committed");
      expect((await run(id, undefined, undefined, "policy-alternate-command")).outcome).toBe(
        "rejected",
      );
      expect((await run(evaluations[1]!.evaluationId, { kind: "stay" })).outcome).toBe("rejected");
      expect(
        (await run(evaluations[2]!.evaluationId, undefined, "fixture.companion")).outcome,
      ).toBe("rejected");
      // Every decided act, the accepted proposal with its private citation too, went in a batch.
      const decided = await truthOf(fixture)(
        "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id NOT LIKE 'trusted:%'",
      );
      expect(String(journal.actsWritten)).toBe(decided);
      const citation = await withClientTransaction(client, { authorization }, async () =>
        client.query(
          `SELECT document FROM clockgrove.decision_cognition_reads WHERE command_id=$1`,
          [id.replace("policy-evaluation:", "policy-command:")],
        ),
      );
      expect(
        decodeCanonicalNode((citation.rows[0] as { document: unknown }).document),
      ).toMatchObject({
        kind: "clockgrove.decision-cognition-reads",
        version: 1,
        evaluationId: id,
        reads: [],
      });
      expect(
        await truthOf(fixture)(`SELECT count(*) FROM clockgrove.events
        WHERE command_id='${id.replace("policy-evaluation:", "policy-command:")}' AND event_type='routine.selected'`),
      ).toBe("1");
      expect(
        await truthOf(
          fixture,
        )(`SELECT principal_id || ':' || count(*) FROM clockgrove.decision_cognition_reads
        WHERE command_id='${id.replace("policy-evaluation:", "policy-command:")}' GROUP BY principal_id`),
      ).toBe("principal-policy:1");
      // A mis-addressed request must be refused before passing private evidence to artifact storage.
      let writeAttempts = 0;
      const noWrite = {
        put: async () => {
          writeAttempts++;
          throw new Error("unexpected artifact write");
        },
        get: artifacts.get.bind(artifacts),
      };
      const locator = {
        ...scope,
        partitionId: provisioned.partition.route.partitionId,
        artifactId,
      };
      for (const activation of ["covered", "new-wake"]) {
        for (const [caller, destination, sessionId, runId] of [
          [
            authorization,
            { ...locator, spaceId: decodeOpaqueId("other-space", "SpaceId") },
            session.sessionId,
            "run-policy",
          ],
          [authorization, locator, "other-session", "run-policy"],
          [authorization, locator, session.sessionId, "absent-run"],
          [
            { ...authorization, principalId: decodeOpaqueId("other-principal", "PrincipalId") },
            locator,
            session.sessionId,
            "run-policy",
          ],
        ] as const) {
          await expect(
            recorder.recordBoundPolicyEvaluation(
              noWrite,
              caller,
              destination,
              sessionId,
              runId,
              activation,
              evidence,
            ),
          ).rejects.toThrow("owner's scoped run");
        }
      }
      expect(
        await recorder.recordBoundPolicyEvaluation(
          noWrite,
          authorization,
          locator,
          session.sessionId,
          "run-policy",
          "covered",
          alternate,
        ),
      ).toEqual(evaluations[0]);
      await truthOf(
        fixture,
      )(`UPDATE clockgrove.agent_runs SET status='abandoned',outcome_code='owner_lost'
          WHERE run_id='run-policy';
        INSERT INTO clockgrove.agent_runs
          (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
           persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        SELECT tenant_id,'retry-run',world_id,timeline_id,partition_id,space_id,session_id,actor_id,
          principal_id,persona_id,activation,input_message_id,'retry-run',model,prompt_version,input_revision,summary
        FROM clockgrove.agent_runs WHERE run_id='run-policy'`);
      expect(
        await recorder.recordBoundPolicyEvaluation(
          noWrite,
          authorization,
          locator,
          session.sessionId,
          "retry-run",
          "covered",
          alternate,
        ),
      ).toEqual(evaluations[0]);
      await expect(
        recorder.recordBoundPolicyEvaluation(
          noWrite,
          authorization,
          locator,
          session.sessionId,
          "run-policy",
          "new-wake",
          evidence,
        ),
      ).rejects.toThrow("owner's scoped run");
      expect(writeAttempts).toBe(0);
    });
  });
}, 60_000);
