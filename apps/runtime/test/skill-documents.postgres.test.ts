// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.9
// test-claim: A turn adopts a governed skill whose saved version compiles; each refusal is typed
//   and writes nothing, and an operator archives the skill
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type ContextInspection,
  type DocumentVersionView,
  decodeConversationSession,
} from "@clockgrove/contracts";
import { compileSkillPolicy } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/skill-documents.postgres.test.ts";
const MEMBER = "local-reader-session";
const OPERATOR = "outsider-session-token";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const GOALS = "Find acorns before winter.";

it.skipIf(isNativeWorldOwnerChild())(
  "owns provider, PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      // The member talks; the operator governs Keeper's documents and inspects, but talks to no one.
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = array_append(grants, 'runtime:world-observe'),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}';
           INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
             SELECT DISTINCT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships;
           INSERT INTO clockgrove.world_memberships (
             tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
             roles, grants, privacy_ceiling, committed_at
           ) SELECT tenant_id, world_id, timeline_id, space_id, 'principal-outsider',
                    'membership-outsider', 'persona-outsider', roles,
                    grants || ARRAY['runtime:world-inspect', 'runtime:actor-govern'],
                    '{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}',
                    now()
               FROM clockgrove.world_memberships WHERE principal_id = 'principal-runtime'`,
        );
      },
    });
  },
  240_000,
);

// Issue 500: an actor's turn writes a governed skill from its own context, adopted only by the
// deterministic validation; every refusal is typed, recorded as a failed validation step, and
// writes nothing; an operator archives it; `document.write` still cannot reach it.
it.skipIf(!isNativeWorldOwnerChild())(
  "a turn adopts a validated SKILL.md as a governed, versioned document",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object, credential = MEMBER) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, credential);
      const SKILL = "skills/snack-dish/SKILL.md";
      const read = async (path: string, documentVersion?: number) => {
        const answer = await post(
          "/v1/runtime/actor-documents/read",
          { actorId: "fixture.keeper", path, ...(documentVersion ? { documentVersion } : {}) },
          OPERATOR,
        );
        return answer as { status: number; body: DocumentVersionView };
      };
      // The operator's goals are in every turn's context, so a skill can cite their version.
      const goals = await post(
        "/v1/runtime/actor-documents/change",
        {
          actorId: "fixture.keeper",
          changeSetId: "skill-goals",
          operations: [{ op: "create", path: "goals.md", content: GOALS }],
        },
        OPERATOR,
      );
      expect(goals.status).toBe(200);
      const goalsId = (goals.body as { documents: { documentId: string }[] }).documents[0]
        ?.documentId as string;
      const session = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      ).sessionId;
      let turn = 0;
      const talk = async (text: string) => {
        const messageId = `skill-${++turn}`;
        const answer = await post("/v1/runtime/talk", { sessionId: session, messageId, text });
        expect(answer.status).toBe(200);
        // The turn completes whatever its proposal became; its validation step says which.
        return (
          await owner.sql(
            `SELECT r.status || ' ' || s.status || ' ' || coalesce(s.outcome_code, '-')
               FROM clockgrove.agent_runs r JOIN clockgrove.run_steps s
                 ON s.tenant_id = r.tenant_id AND s.run_id = r.run_id AND s.kind = 'validation'
              WHERE r.input_message_id = '${messageId}'`,
          )
        ).trim();
      };
      const sections = {
        Trigger: "Keeper is asked to fill the snack dish.",
        Preconditions: "The dish is empty.",
        Steps: "1. Look at the dish.\n2. Fill it with acorns.",
        Capabilities: "- perception.list",
        Evidence: `- document:${goalsId}@1`,
        Confidence: "0.8",
        "Owner and scope": "Keeper, this world timeline.",
        "Safety class": "actor-write",
      };
      const skill = (changes: Partial<Record<keyof typeof sections, string | null>> = {}) =>
        Object.entries({ ...sections, ...changes })
          .filter(([, body]) => body !== null)
          .map(([name, body]) => `## ${name}\n${body}\n`)
          .join("");
      const propose = (content: string, pad = "") =>
        talk(`fixture:propose ${SKILL}${pad}\n${content}`);
      const versions = async () =>
        Number(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.actor_document_versions v
               JOIN clockgrove.actor_documents d
                 ON d.tenant_id = v.tenant_id AND d.document_id = v.document_id
              WHERE d.path = '${SKILL}'`,
          ),
        );

      // Adoption: every section present, every citation in the turn's manifest, every capability
      // held. The read names its change set, the model proposer, its run and the text's hash.
      const fixture = await readFile(
        new URL(`../../../packages/kernel/test/fixtures/compiled-policy/${SKILL}`, import.meta.url),
        "utf8",
      );
      const v1 = fixture.replace("document:fixture-goals@1", `document:${goalsId}@1`);
      expect(await propose(v1)).toBe("completed succeeded -");
      const first = await read(SKILL);
      expect(first.status).toBe(200);
      expect([
        first.body.version,
        first.body.kind,
        first.body.writeClass,
        first.body.proposer,
        first.body.sourceHash,
        first.body.content,
        first.body.changeSetId,
      ]).toEqual([1, "skill", "governed", "model", sha(v1), v1, `${first.body.runId}:documents`]);
      expect(first.body.runId).toMatch(/^run-/u);
      expect(compileSkillPolicy(first.body, ["perception.list"])).toMatchObject({
        status: "compiled",
        artifact: {
          source: { version: 1, sourceHash: sha(v1) },
          requiredCapabilities: ["perception.list"],
        },
      });

      // Refusals: each typed, a failed validation step, the turn completed, nothing written.
      const refusals: [string, string][] = [
        [skill({ "Safety class": null }), "skill_section_missing"],
        [skill({ Evidence: "- document:document-elsewhere@1" }), "skill_citation_refused"],
        [skill({ Capabilities: "- perception.list\n- mcp.fetch" }), "skill_capability_not_granted"],
      ];
      for (const [content, code] of refusals)
        expect(await propose(content)).toBe(`completed failed ${code}`);
      expect(await propose(v1, " +8192")).toBe("completed failed document_too_large");
      expect(await versions()).toBe(1);

      // `document.write` still refuses a governed path, the skill's included.
      const write = await post("/v1/runtime/talk", {
        sessionId: session,
        messageId: "skill-write",
        text: `fixture:use document.write ${JSON.stringify({ path: SKILL, content: skill() })}`,
      });
      expect(write.status).toBe(200);
      expect(
        (
          await owner.sql(
            `SELECT s.status || ' ' || s.outcome_code FROM clockgrove.run_steps s
               JOIN clockgrove.agent_runs r ON r.tenant_id = s.tenant_id AND r.run_id = s.run_id
              WHERE r.input_message_id = 'skill-write' AND s.kind = 'world_command_proposal'`,
          )
        ).trim(),
      ).toBe("failed write_class_refused");
      expect(await versions()).toBe(1);

      // Version 2, which may cite version 1 now in its context; both stay readable by number.
      const v2 = skill({
        Steps: "1. Look at the dish.\n2. Fill it with acorns.\n3. Tell the caretaker.",
        Evidence: `- document:${goalsId}@1\n- document:${first.body.documentId}@1`,
      });
      expect(await propose(v2)).toBe("completed succeeded -");
      const [one, two] = [await read(SKILL, 1), await read(SKILL, 2)];
      expect([one.body.version, one.body.content, two.body.version, two.body.content]).toEqual([
        1,
        v1,
        2,
        v2,
      ]);
      // The envelope stays at version 1: `documentVersion` is the document's.
      expect(
        (
          await owner.request(
            "/v1/runtime/actor-documents/read",
            { version: 2, ...owner.scope, actorId: "fixture.keeper", path: SKILL },
            OPERATOR,
          )
        ).status,
      ).toBe(400);

      // Archiving is the operator's change set under `runtime:actor-govern`; the member has none.
      const archive = (credential: string) =>
        post(
          "/v1/runtime/actor-documents/change",
          {
            actorId: "fixture.keeper",
            changeSetId: `skill-archive-${credential}`,
            operations: [{ op: "archive", path: SKILL, expectedVersion: 2 }],
          },
          credential,
        );
      expect((await archive(MEMBER)).status).toBe(403);
      expect((await archive(OPERATOR)).status).toBe(200);
      expect(await talk("What is in the dish?")).toBe("");
      const runId = (
        await owner.sql(
          `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id = 'skill-${turn}'`,
        )
      ).trim();
      const manifest = (
        (await post("/v1/runtime/context/inspect", { runId }, OPERATOR)).body as ContextInspection
      ).manifest;
      expect(
        manifest.entries
          .filter((entry) => entry.source === "document")
          .map((entry) => [
            entry.label,
            entry.version,
            entry.writeClass,
            entry.decision,
            entry.rule,
          ]),
      ).toEqual([
        ["goals.md", 1, "governed", "included", null],
        [SKILL, 3, "governed", "excluded", "document_archived"],
      ]);
      for (const n of [1, 2, 3]) expect((await read(SKILL, n)).status).toBe(200);
      expect([(await read(SKILL)).body.state, (await read(SKILL)).body.content]).toEqual([
        "archived",
        v2,
      ]);

      // A 1,001st version is refused: a second skill holds 1,000 (versions 2 to 1,000 seeded).
      const BOWL = "skills/water-bowl/SKILL.md";
      expect(await talk(`fixture:propose ${BOWL}\n${v1}`)).toBe("completed succeeded -");
      await owner.sql(
        `BEGIN;
         SELECT set_config('app.privacy_ceiling',
           '{"version":1,"allowedCategories":["private_cognition"]}', true);
         INSERT INTO clockgrove.document_change_sets (
           tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id,
           status, operation_count
         ) SELECT tenant_id, 'skill-seed', world_id, timeline_id, actor_id, 'operator',
                  'principal-outsider', 'committed', 1
             FROM clockgrove.actor_documents WHERE path = '${BOWL}';
         INSERT INTO clockgrove.actor_document_versions (
           tenant_id, document_id, version, world_id, timeline_id, actor_id, state, content,
           byte_length, source_hash, change_set_id
         ) SELECT v.tenant_id, v.document_id, n, v.world_id, v.timeline_id, v.actor_id, 'active',
                  v.content, v.byte_length, v.source_hash, 'skill-seed'
             FROM clockgrove.actor_document_versions v
             JOIN clockgrove.actor_documents d
               ON d.tenant_id = v.tenant_id AND d.document_id = v.document_id AND v.version = 1
            CROSS JOIN generate_series(2, 1000) AS n
            WHERE d.path = '${BOWL}' ORDER BY n;
         COMMIT;`,
      );
      expect((await read(BOWL)).body.version).toBe(1000);
      expect(await talk(`fixture:propose ${BOWL}\n${v1}`)).toBe(
        "completed failed version_limit_reached",
      );
      expect((await read(BOWL)).body.version).toBe(1000);
    });
  },
  180_000,
);
