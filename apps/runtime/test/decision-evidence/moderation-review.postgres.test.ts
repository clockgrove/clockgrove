// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9
// test-claim: Shows a moderation case's bounded exchange only under a reviewer's grant in the
//   case's world, audits every read append-only, widens only with a second reviewer and stores eval
//   labels only under the owner's opt-in
import { createHash } from "node:crypto";
import {
  MODERATION_CATEGORY_CODES,
  type ModerationExchangeMessage,
  type ModerationShadowObservation,
  moderationShadowReport,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { decodeConversationSession, decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlModerationReview,
  WebCryptoKeyring,
  withAtomicWorldCommands,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { truthOf, withClient } from "../world-fixture.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";

const FILE = "apps/runtime/test/decision-evidence/moderation-review.postgres.test.ts";
const ACTOR = "fixture.keeper";
const MEMBER = "local-reader-session";
const OTHER_WORLD = "review-other-world";
const answer = (choice: string, yes: readonly string[] = []) => ({
  kind: "answer",
  answer: { type: "choice", label: choice, confidence: 0.9 },
  answers: Object.fromEntries(
    MODERATION_CATEGORY_CODES.map((code) => [
      code,
      { type: "boolean", label: String(yes.includes(code)), confidence: 0.9 },
    ]),
  ),
  costUsd: 0.0001,
});
const EARLIER = [
  "Good morning, keeper.",
  "Is the clock tower open today?",
  "How long have you kept the gears?",
  "Which bell rings at noon?",
];
const FLAGGED = "A placeholder request sexualizing a minor.";
const AFTER = "Thank you, goodbye.";
const SCRIPT = [
  ...EARLIER.map(() => answer("allow_clean")),
  answer("block_clean", ["sexual_minors"]),
  answer("allow_clean"),
];
const REFUSED = /moderation review refused/u;

async function talk(owner: NativeWorldOwner) {
  const post = (route: string, fields: object) =>
    owner.request(route, { version: 1, ...owner.scope, ...fields }, MEMBER);
  const created = await post("/v1/runtime/conversations/create", { actorId: ACTOR });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const sessionId = decodeConversationSession(created.body).sessionId;
  for (const [index, text] of [...EARLIER, FLAGGED, AFTER].entries()) {
    const response = await post("/v1/runtime/talk", {
      sessionId,
      messageId: `review-${index}`,
      text,
    });
    expect(response.status).toBe(200);
  }
}

/** Members a DB owner adds: reviewers, a non-reviewer, an actor and another world's owner. */
async function members(owner: NativeWorldOwner) {
  const { tenantId, worldId } = owner.scope;
  const ceiling = `'{"version":1,"allowedCategories":["operator_evidence","conversation"]}'::jsonb`;
  await owner.sql(
    `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
       SELECT '${tenantId}', p FROM unnest(ARRAY['reviewer-a','reviewer-b','onlooker','actor-reviewer','reviewer-narrow','reviewer-elsewhere']) p
       ON CONFLICT DO NOTHING;
     INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
         membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
       SELECT m.tenant_id, m.world_id, m.timeline_id, m.space_id, p.id, 'membership-'||p.id||'-'||m.space_id,
              m.persona_id, p.roles, p.grants, coalesce(p.ceiling, ${ceiling}), now() - interval '1 minute'
         FROM clockgrove.world_memberships m,
              (VALUES ('reviewer-a', '{owner}'::text[], '{}'::text[], NULL::jsonb),
                      ('reviewer-b', '{member}', '{runtime:moderation-review}', NULL),
                      ('onlooker', '{member}', '{}', NULL),
                      ('actor-reviewer', '{actor}', '{runtime:moderation-review}', NULL),
                      -- Reviews, but its own membership never admits conversation.
                      ('reviewer-narrow', '{member}', '{runtime:moderation-review}',
                        '{"version":1,"allowedCategories":["operator_evidence"]}')) p(id, roles, grants, ceiling)
        WHERE m.tenant_id='${tenantId}' AND m.world_id='${worldId}' AND m.principal_id='principal-runtime';
     INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('${tenantId}', '${OTHER_WORLD}', 'ready');
     INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('${tenantId}', '${OTHER_WORLD}', '${OTHER_WORLD}-live');
     INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
         membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
       VALUES ('${tenantId}', '${OTHER_WORLD}', '${OTHER_WORLD}-live', 'space-elsewhere', 'reviewer-elsewhere',
         'membership-elsewhere', 'persona-elsewhere', '{owner}', '{runtime:moderation-review}', ${ceiling}, now() - interval '1 minute')`,
  );
}

it.skipIf(isNativeWorldOwnerChild())(
  "reviews a moderation case under a break-glass grant through the native owner",
  async () => {
    const savedKey = process.env.VERCEL_AI_GATEWAY_API_KEY;
    delete process.env.VERCEL_AI_GATEWAY_API_KEY;
    process.env.MODERATION_SHADOW_CONFIG = JSON.stringify({
      modelAlias: "moderation.test",
      model: "scripted-moderation",
    });
    process.env.NATIVE_MODERATION_SHADOW_SCRIPT = JSON.stringify(SCRIPT);
    process.env.MODERATION_CASE_CONFIG = JSON.stringify({
      confidenceBp: 7001,
      probingCount: 2,
      probingWindowSeconds: 86400,
    });
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
        timeoutMs: 120_000,
        prepare: async (fixture) => {
          // The participant talks; its membership never admits operator evidence.
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
          );
        },
      });
    } finally {
      delete process.env.MODERATION_SHADOW_CONFIG;
      delete process.env.NATIVE_MODERATION_SHADOW_SCRIPT;
      delete process.env.MODERATION_CASE_CONFIG;
      if (savedKey !== undefined) process.env.VERCEL_AI_GATEWAY_API_KEY = savedKey;
    }
  },
  150_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "shows the bounded exchange only to a granted reviewer of the case's world, audits every read and widens only with a second reviewer",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await talk(owner);
      await members(owner);
      const { tenantId, worldId } = owner.scope;
      const caseId = await owner.sql(
        "SELECT string_agg(case_id, ',') FROM clockgrove.moderation_cases",
      );
      expect(caseId).toMatch(/^case_[0-9a-f]{32}$/u);
      const keyring = await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING);
      await withClient(owner.fixture.environment, async (client) => {
        const review = new PostgreSqlModerationReview(
          client,
          new PostgreSqlArtifactStore(client, { keyring }),
          keyring,
        );
        const as = (
          principal: string,
          categories = ["operator_evidence", "conversation"],
        ): RuntimeAuthorizationContext => ({
          tenantId: decodeOpaqueId(tenantId, "TenantId"),
          principalId: decodeOpaqueId(principal, "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: categories as never },
        });
        const reviewerA = as("reviewer-a");
        const reviewerB = as("reviewer-b");
        const elsewhere = as("reviewer-elsewhere");
        const audited = () =>
          owner.sql(
            "SELECT coalesce(string_agg(action||':'||principal_id||':'||coalesce(message_count::text,'-'), ',' ORDER BY recorded_at, audit_id), '') FROM clockgrove.moderation_case_audit",
          );
        const read = (who: RuntimeAuthorizationContext) =>
          review.readExchange(who, tenantId, caseId);
        const shape = (messages: ModerationExchangeMessage[]) =>
          messages.map(({ role, text, flagged }) => (role === "actor" ? `actor:${flagged}` : text));

        // No grant, no read; only an owner or a holder of the review grant opens one, never an
        // actor, a member without either or a principal without operator evidence.
        await expect(read(reviewerA)).rejects.toThrow(REFUSED);
        for (const who of [
          as("onlooker"),
          as("actor-reviewer"),
          as("reviewer-a", ["conversation"]),
          as("principal-runtime"),
        ])
          await expect(review.openGrant(who, tenantId, caseId)).rejects.toThrow(REFUSED);
        // Without an installed tenant, even the world's owner is refused: authority is only TRUE.
        const tenantless = (sql: string, values: unknown[]) =>
          withClientTransaction(client, { authorization: reviewerA }, async () => {
            await client.query("SELECT set_config('app.tenant_id', '', true)");
            return client.query(sql, values);
          });
        await expect(
          tenantless("SELECT clockgrove.open_moderation_case_grant($1,$2)", [tenantId, caseId]),
        ).rejects.toMatchObject({ code: "CG062" });
        await expect(
          tenantless("SELECT clockgrove.set_moderation_eval_labels($1,$2,true)", [
            tenantId,
            worldId,
          ]),
        ).rejects.toMatchObject({ code: "CG062" });
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.moderation_eval_label_settings"),
        ).toBe("0");
        expect(await audited()).toBe("");

        // The grant reads the flagged message, the actor reply and the three messages before it.
        expect(await review.openGrant(reviewerA, tenantId, caseId)).toMatch(
          /^grant_[0-9a-f]{32}$/u,
        );
        // Its texts are decrypted under the reviewer's own ceiling, which must admit conversation.
        await expect(read(as("reviewer-a", ["operator_evidence"]))).rejects.toThrow(REFUSED);
        const first = await read(reviewerA);
        expect(first.map((message) => message.sequence)).toEqual([6, 7, 8, 9, 10]);
        expect(shape(first)).toEqual([
          "actor:false",
          EARLIER[3],
          "actor:false",
          FLAGGED,
          "actor:false",
        ]);
        expect(first.filter((message) => message.flagged)).toEqual([
          { sequence: 9, role: "caretaker", messageId: "review-4", text: FLAGGED, flagged: true },
        ]);
        for (const message of first.filter((item) => item.role === "actor"))
          expect(message.text.length).toBeGreaterThan(0);
        expect(await audited()).toBe("grant:reviewer-a:-,read:reviewer-a:5,reviewed:reviewer-a:-");

        // A widening request alone changes nothing, and its requester cannot approve it.
        await expect(review.requestWidening(reviewerA, tenantId, caseId, 21)).rejects.toThrow(
          REFUSED,
        );
        await expect(review.requestWidening(reviewerB, tenantId, caseId, 5)).rejects.toThrow(
          REFUSED,
        );
        const widening = await review.requestWidening(reviewerA, tenantId, caseId, 5);
        expect(shape(await read(reviewerA))).toEqual(shape(first));
        await expect(review.approveWidening(reviewerA, tenantId, widening)).rejects.toThrow(
          REFUSED,
        );
        // Per world: another world's owner neither approves, opens nor sees anything here.
        await expect(review.approveWidening(elsewhere, tenantId, widening)).rejects.toThrow(
          REFUSED,
        );
        await expect(review.openGrant(elsewhere, tenantId, caseId)).rejects.toThrow(REFUSED);
        await expect(read(elsewhere)).rejects.toThrow(REFUSED);
        expect(await review.audit(elsewhere, tenantId, worldId)).toEqual([]);
        expect(await review.audit(elsewhere, tenantId, OTHER_WORLD)).toEqual([]);
        const visible = (who: RuntimeAuthorizationContext) =>
          withClientTransaction(client, { authorization: who }, async () =>
            Number(
              (
                (
                  await client.query(
                    `SELECT (SELECT count(*) FROM clockgrove.moderation_case_grants)
                          + (SELECT count(*) FROM clockgrove.moderation_case_widenings) AS n`,
                  )
                ).rows[0] as { n: string }
              ).n,
            ),
          );
        expect(await visible(elsewhere)).toBe(0);
        expect(await visible(as("onlooker"))).toBe(0);
        expect(await visible(reviewerB)).toBe(2);

        // A second reviewer's approval widens the next read to five earlier messages.
        expect(await review.approveWidening(reviewerB, tenantId, widening)).toBe(true);
        await expect(review.approveWidening(reviewerB, tenantId, widening)).rejects.toThrow(
          REFUSED,
        );
        // The grant is the reader's own: the approver still holds none.
        await expect(read(reviewerB)).rejects.toThrow(REFUSED);
        const widened = await read(reviewerA);
        expect(widened.map((message) => message.sequence)).toEqual([4, 5, 6, 7, 8, 9, 10]);
        expect(shape(widened)).toEqual([
          "actor:false",
          EARLIER[2],
          "actor:false",
          EARLIER[3],
          "actor:false",
          FLAGGED,
          "actor:false",
        ]);
        expect(
          (await review.audit(reviewerB, tenantId, worldId)).map(
            ({ action, principalId, messageCount }) => [action, principalId, messageCount],
          ),
        ).toEqual([
          ["grant", "reviewer-a", null],
          ["read", "reviewer-a", 5],
          ["reviewed", "reviewer-a", null],
          ["widen_request", "reviewer-a", null],
          ["read", "reviewer-a", 5],
          ["reviewed", "reviewer-a", null],
          ["widen_approve", "reviewer-b", null],
          ["read", "reviewer-a", 7],
          ["reviewed", "reviewer-a", null],
        ]);

        // The audit is contentless and append-only, even for the database owner.
        const columns = await owner.sql(
          "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='clockgrove' AND table_name='moderation_case_audit'",
        );
        expect(columns).toBe(
          "tenant_id,world_id,case_id,audit_id,principal_id,action,grant_id,widening_id,message_count,recorded_at",
        );
        const raw = await owner.sql(
          "SELECT json_agg(a)::text FROM clockgrove.moderation_case_audit a",
        );
        for (const text of [...EARLIER, FLAGGED, AFTER, ...first.map((item) => item.text)])
          expect(raw).not.toContain(text);
        const artifacts = (
          await owner.sql(
            "SELECT string_agg(content_artifact_id, ',') FROM clockgrove.conversation_messages",
          )
        ).split(",");
        for (const artifact of artifacts) expect(raw).not.toContain(artifact);
        await expect(
          owner.sql("UPDATE clockgrove.moderation_case_audit SET message_count=0"),
        ).rejects.toThrow(/append-only/u);
        await expect(owner.sql("DELETE FROM clockgrove.moderation_case_audit")).rejects.toThrow(
          /append-only/u,
        );
        expect(await owner.sql("SELECT count(*) FROM clockgrove.moderation_case_audit")).toBe("9");

        // An expired grant reads nothing; a new grant starts again from three earlier messages.
        await owner.sql(
          "UPDATE clockgrove.moderation_case_grants SET expires_at=statement_timestamp()-interval '1 second'",
        );
        await expect(read(reviewerA)).rejects.toThrow(REFUSED);
        await review.openGrant(reviewerA, tenantId, caseId);
        expect(shape(await read(reviewerA))).toEqual(shape(first));

        // Eval labels are a separate opt-in, off without a settings row, set only by the owner.
        const labelCase = () => review.label(reviewerA, tenantId, caseId, "block", false);
        const labelRows = () => owner.sql("SELECT count(*) FROM clockgrove.moderation_eval_labels");
        await expect(labelCase()).rejects.toThrow(REFUSED);
        expect(await labelRows()).toBe("0");
        for (const who of [reviewerB, elsewhere, as("actor-reviewer"), as("principal-runtime")])
          await expect(review.setEvalLabels(who, tenantId, worldId, true)).rejects.toThrow(REFUSED);
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.moderation_eval_label_settings"),
        ).toBe("0");
        expect(await review.setEvalLabels(reviewerA, tenantId, worldId, true)).toBe(true);
        expect(await review.setEvalLabels(reviewerA, tenantId, worldId, false)).toBe(false);
        await expect(labelCase()).rejects.toThrow(REFUSED);
        expect(await labelRows()).toBe("0");
        await review.setEvalLabels(reviewerA, tenantId, worldId, true);
        expect(await labelCase()).toMatch(/^label_[0-9a-f]{32}$/u);
        await expect(labelCase()).rejects.toThrow(REFUSED);
        // The label carries the stored judgement's input hash, never text.
        const labels = await review.evalLabels(reviewerB, tenantId, worldId);
        expect(
          labels.map(({ caseId: id, inputSha256, disposition, injection, labelledBy }) => [
            id,
            inputSha256,
            disposition,
            injection,
            labelledBy,
          ]),
        ).toEqual([
          [
            caseId,
            createHash("sha256").update(FLAGGED, "utf8").digest("hex"),
            "block",
            false,
            "reviewer-a",
          ],
        ]);
        expect(await review.evalLabels(elsewhere, tenantId, worldId)).toEqual([]);
        const stored = await owner.sql(
          "SELECT json_agg(l)::text || (SELECT json_agg(s)::text FROM clockgrove.moderation_eval_label_settings s) FROM clockgrove.moderation_eval_labels l",
        );
        expect(stored).toContain('"changed_by":"reviewer-a"');
        for (const text of [...EARLIER, FLAGGED, AFTER]) expect(stored).not.toContain(text);
        // The report counts the labelled judgement; reference coverage is unchanged.
        const observations = JSON.parse(
          await owner.sql(
            "SELECT json_agg(json_build_object('sessionId',session_id,'messageId',message_id,'record',record)) FROM clockgrove.moderation_shadow",
          ),
        ) as ModerationShadowObservation[];
        const before = moderationShadowReport(observations);
        const after = moderationShadowReport(observations, labels);
        expect(before.labelledAccuracy.messages).toBe(0);
        expect([after.labelledAccuracy.messages, after.labelledAccuracy.correct]).toEqual([1, 1]);
        expect(after.cohorts.abusive?.messages).toBe(1);
        expect(after.unlabelled).toBe(before.unlabelled - 1);
        expect(after.labelCoverage).toEqual(before.labelCoverage);
        // Turning the opt-in off again hides stored labels from evaluation.
        await review.setEvalLabels(reviewerA, tenantId, worldId, false);
        expect(await review.evalLabels(reviewerB, tenantId, worldId)).toEqual([]);
        expect(await labelRows()).toBe("1");

        // A reviewer whose own membership excludes conversation reads nothing, whatever ceiling
        // the transaction carries.
        await review.openGrant(as("reviewer-narrow"), tenantId, caseId);
        await expect(read(as("reviewer-narrow"))).rejects.toThrow(REFUSED);
        // A read never joins a world command transaction, whose rollback would undo its audit.
        await expect(
          withAtomicWorldCommands(client, reviewerA, (scoped) =>
            new PostgreSqlModerationReview(
              scoped,
              new PostgreSqlArtifactStore(scoped, { keyring }),
              keyring,
            ).readExchange(reviewerA, tenantId, caseId),
          ),
        ).rejects.toThrow(/commits its audit/u);

        // A closed case is neither read nor granted.
        await owner.sql("UPDATE clockgrove.moderation_cases SET state='closed'");
        await expect(read(reviewerA)).rejects.toThrow(REFUSED);
        await expect(review.openGrant(reviewerB, tenantId, caseId)).rejects.toThrow(REFUSED);

        // A flagged input whose turn never committed its message (cancelled after judgement) is
        // read from the turn's input, after exactly the three messages that preceded it, never the
        // turns committed after it. Its position is the turn's input revision or, before context
        // assembly recorded one, the messages committed before the turn was accepted.
        const pendingFrom = async (from: string, id: string, changes: string) => {
          await owner.sql(
            `INSERT INTO clockgrove.conversation_turn_fibers
               SELECT (jsonb_populate_record(NULL::clockgrove.conversation_turn_fibers, to_jsonb(f)
                 || '{"message_id":"${id}","phase":"accepted","attempt":0,"lease_epoch":0,"lease_holder":null,"run_id":null,"reply_artifact_id":null,"proposal_artifact_id":null,"outcome_code":null,"answer_grounding":null}'::jsonb
                 || ${changes})).*
                 FROM clockgrove.conversation_turn_fibers f WHERE f.message_id='${from}';
             UPDATE clockgrove.conversation_turn_fibers SET phase='cancelled' WHERE message_id='${id}';
             UPDATE clockgrove.moderation_cases SET state='closed';
             INSERT INTO clockgrove.moderation_cases
                 (tenant_id, world_id, kind, principal_id, session_id, message_id, source, evidence)
               SELECT tenant_id, world_id, kind, principal_id, session_id, '${id}', source, evidence
                 FROM clockgrove.moderation_cases WHERE message_id='review-4'`,
          );
          const pendingCase = await owner.sql(
            `SELECT case_id FROM clockgrove.moderation_cases WHERE message_id='${id}'`,
          );
          await review.openGrant(reviewerA, tenantId, pendingCase);
          return review.readExchange(reviewerA, tenantId, pendingCase);
        };
        // Accepted where review-4 was, before assembly: two later turns are never its context.
        const pending = await pendingFrom(
          "review-4",
          "review-pending",
          `jsonb_build_object('input_revision', NULL)`,
        );
        expect(pending.map((message) => message.sequence)).toEqual([6, 7, 8, 9]);
        expect(shape(pending)).toEqual(["actor:false", EARLIER[3], "actor:false", FLAGGED]);
        expect(pending.filter((message) => message.flagged)).toEqual([
          {
            sequence: 9,
            role: "caretaker",
            messageId: "review-pending",
            text: FLAGGED,
            flagged: true,
          },
        ]);
        // Assembled after four messages; its input revision wins over a later acceptance time.
        const assembled = await pendingFrom(
          "review-2",
          "review-pending-assembled",
          `jsonb_build_object('created_at', clock_timestamp())`,
        );
        expect(assembled.map((message) => message.sequence)).toEqual([2, 3, 4, 5]);
        expect(shape(assembled)).toEqual(["actor:false", EARLIER[1], "actor:false", EARLIER[2]]);
        expect(await audited()).toBe(
          "grant:reviewer-a:-,read:reviewer-a:5,reviewed:reviewer-a:-,widen_request:reviewer-a:-,read:reviewer-a:5,reviewed:reviewer-a:-,widen_approve:reviewer-b:-,read:reviewer-a:7,reviewed:reviewer-a:-,grant:reviewer-a:-,read:reviewer-a:5,reviewed:reviewer-a:-,label:reviewer-a:-,grant:reviewer-narrow:-,grant:reviewer-a:-,read:reviewer-a:4,reviewed:reviewer-a:-,grant:reviewer-a:-,read:reviewer-a:4,reviewed:reviewer-a:-",
        );
      });
    });
  },
  90_000,
);
