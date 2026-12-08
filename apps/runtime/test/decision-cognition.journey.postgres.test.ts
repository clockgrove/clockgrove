import { type ContextInspection, decodeConversationSession } from "@clockgrove/contracts";
import { beliefRevisionId } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { adoptStayPolicy, configurePolicyWake } from "./policy-wake-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { forkAsAuthor } from "./world-owner/author-fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 499: an inspector follows one routine decision of the keeper's back through the belief
// revisions it read, their episodes and perceptions, to the world events behind them.
const FILE = "apps/runtime/test/decision-cognition.journey.postgres.test.ts";
const KEEPER = "fixture.keeper";
const ceiling = (categories: string[]) =>
  `UPDATE clockgrove.world_memberships SET privacy_ceiling = '${JSON.stringify({ version: 1, allowedCategories: categories })}'`;

it.skipIf(isNativeWorldOwnerChild())(
  "follows a keeper's decision back to the world events behind the beliefs it read",
  () =>
    runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      timeoutMs: 420_000,
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = grants || ARRAY['runtime:world-observe', 'runtime:world-inspect', 'runtime:world-author'];
           ${ceiling(["public_scene", "operator_evidence", "private_cognition"])}`,
        );
      },
    }),
  480_000,
);

const fixtureIt = it.skipIf(!isNativeWorldOwnerChild());
const json = async <T>(owner: NativeWorldOwner, sql: string) =>
  JSON.parse(await owner.sql(`SELECT coalesce((${sql})::text, 'null')`)) as T;
const partitionRevision = async (owner: NativeWorldOwner) =>
  BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states"));

interface Decision {
  readonly commandId: string;
  readonly draftIndex: number;
}
type Row = Record<string, unknown> & {
  readonly eventId?: string;
  readonly episodeId?: string;
  readonly payload: Record<string, unknown>;
};
const inspect = (owner: NativeWorldOwner, decision: Decision, page?: number, timelineId?: string) =>
  owner.request("/v1/runtime/decision-cognition", {
    version: 1,
    ...owner.scope,
    ...(timelineId === undefined ? {} : { timelineId }),
    ...decision,
    ...(page === undefined ? {} : { page }),
  });
let changed: Decision;
let policyDecision: Decision;
let history: Decision;
let beliefId = "";
let step = 0;
let at = 0n;

/** Advances `by` (six hours) and runs a perception pass, so cognition settles; answers the command ID. */
async function advance(owner: NativeWorldOwner, by = 21_600_000n): Promise<string> {
  at += by;
  const commandId = `advance-${(step += 1)}`;
  expect((await owner.submit(advanceCommand(owner.world, commandId, at, null))).status).toBe(200);
  await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
  return commandId;
}

/** Advances six hours at a time until a keeper decision reads its belief at `revision`. */
async function decisionReading(owner: NativeWorldOwner, revision: number): Promise<Decision> {
  for (let tries = 0; tries < 20; tries += 1) {
    const commandId = await advance(owner);
    const found = await json<Decision>(
      owner,
      `SELECT json_build_object('commandId', command_id, 'draftIndex', draft_index)
         FROM clockgrove.decision_cognition_reads
        WHERE command_id = '${commandId}' AND object_id = '${KEEPER}'
          AND document::text ~ 'learned:${beliefId || "belief:[0-9a-f]+"}@${revision}"' LIMIT 1`,
    );
    if (found !== null) return found;
  }
  throw new Error(`no keeper decision read revision ${revision}`);
}

/** A stored cognitive row, as the chain names it. */
const stored = (owner: NativeWorldOwner, id: unknown, key: string) =>
  json<Row>(
    owner,
    `SELECT json_build_object('${key}', event_id, 'schemaVersion', schema_version,
        'simulationTime', simulation_time::text, 'payload', payload)
       FROM clockgrove.cognitive_events WHERE event_id = '${id}'`,
  );

/** The chain's revisions `from`, `from - 1`, …, 1 of the belief, built from the stored rows. */
async function chainOf(owner: NativeWorldOwner, from: number) {
  const revisions = [];
  for (let revision = from; revision >= 1; revision -= 1) {
    const row = await json<Row>(
      owner,
      `SELECT json_build_object('eventId', event_id, 'schemaVersion', schema_version, 'payload', payload)
         FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'
          AND payload->>'beliefId' = '${beliefId}' AND (payload->>'revision')::int = ${revision}`,
    );
    const episode = await stored(owner, row.payload.episodeId, "episodeId");
    const perceptions = [];
    for (const id of episode.payload.perceptionIds as string[]) {
      const perception = await stored(owner, id, "perceptionId");
      const { sourceEventId, sourceEventType, sourceRevision } = perception.payload;
      perceptions.push({
        ...perception,
        source: { eventId: sourceEventId, eventType: sourceEventType, revision: sourceRevision },
      });
    }
    revisions.push({
      ref: `learned:${beliefId}@${from}`,
      read: revision === from,
      beliefId,
      revision,
      previousRevisionId: row.payload.previousRevisionId,
      ...row,
      episode: { ...episode, perceptions },
    });
  }
  return revisions;
}

const available = (decision: Decision, page: number, revisions: unknown[]) => ({
  status: 200,
  body: {
    version: 1,
    status: "available",
    privacyClass: "private_cognition",
    ...decision,
    objectId: KEEPER,
    page,
    pageSize: 64,
    nextPage: null,
    revisions,
  },
});

fixtureIt(
  "explains the keeper's changed decision through the revision it read, and leaves why unchanged",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      // The household fills the holders, the keeper eats (revision 1); its next decision reads it.
      changed = await decisionReading(owner, 1);
      beliefId = await owner.sql(
        `SELECT substring(document::text from 'learned:(belief:[0-9a-f]+)@1"')
           FROM clockgrove.decision_cognition_reads
          WHERE command_id = '${changed.commandId}' AND draft_index = ${changed.draftIndex}`,
      );
      const why = await owner.request("/v1/runtime/why", {
        version: 1,
        ...owner.scope,
        commandId: changed.commandId,
      });
      expect(why.status).toBe(200);
      const { drafts } = (why.body as { traces: { drafts: Record<string, unknown>[] } }).traces;
      expect(Object.keys(drafts[changed.draftIndex] ?? {}).sort()).toEqual([
        "candidates",
        "draftIndex",
        "inputRevision",
        "objectId",
        "policyVersion",
        "schemaVersion",
        "selectedAction",
        "selectionTier",
        "simulationTime",
      ]);
      expect(JSON.stringify(why.body)).not.toMatch(/learned:|belief|episode:|perception/u);

      // Revision 1, its episode and perceptions are the stored rows; each perception's source is
      // the keeper's committed meal.
      const chain = await chainOf(owner, 1);
      expect(await inspect(owner, changed)).toEqual(available(changed, 0, chain));
      const sources = chain.flatMap(({ episode }) => episode.perceptions.map((p) => p.source));
      expect(sources.length).toBeGreaterThan(0);
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.events WHERE event_type = 'resource.consumed'
              AND event_id IN (${sources.map((source) => `'${source.eventId}'`).join(", ")})`,
        ),
      ).toBe(String(new Set(sources.map((source) => source.eventId)).size));
    });
  },
  300_000,
);

fixtureIt(
  "follows a policy action through its adopted skill to the keeper's perceived source events",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:actor-govern','runtime:world-command']))",
      );
      await owner.sql(
        ceiling(["public_scene", "operator_evidence", "private_cognition", "conversation"]),
      );
      const { documentId, patch, adopt, novel } = await adoptStayPolicy(
        owner,
        KEEPER,
        `learned:${beliefId}@1`,
      );
      const { configuration, post } = await configurePolicyWake(
        owner,
        "Consider the changed world",
        KEEPER,
      );
      await post("wake", {
        wake: {
          configurationId: configuration.id,
          causalRoot: "inspector-policy",
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: "inspector-policy",
        },
      });
      await expect
        .poll(() =>
          owner.sql(
            "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='inspector-policy' AND status='completed'",
          ),
        )
        .toBe("1");
      const decision = await json<Decision>(
        owner,
        "SELECT json_build_object('commandId',command_id,'draftIndex',draft_index) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
      );
      policyDecision = decision;
      await patch(novel, 1);
      await adopt("replacement-binding", 2);
      await owner.sql(ceiling(["public_scene", "private_cognition"]));
      const response = await inspect(owner, decision);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const body = response.body as {
        revisions: unknown[];
        policy: {
          skill: { documentId: string; version: number };
          binding: unknown;
          action: unknown;
        };
      };
      expect(body.revisions).toEqual(await chainOf(owner, 1));
      expect(body.policy.skill).toMatchObject({ documentId, version: 1 });
      expect(body.policy.binding).toEqual({ bindingId: "wake-binding", version: 1 });
      expect(body.policy.action).toEqual({ kind: "stay" });
      await owner.sql(ceiling(["public_scene", "operator_evidence", "private_cognition"]));
    });
  },
  300_000,
);

fixtureIt(
  "walks the post-contradiction decision back through the contradicted revision 2 to revision 1",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      // As in the learning run (`learned-snack-dish`): the keeper eats at the snack dish (revision 1,
      // supports) and then empties it (revision 2, contradicts: 7500 - 5000 = 2500, `contradicted`).
      // A contradicted belief is given to no decision, so the post-contradiction decision that reads
      // this belief reads the revision after it: the keeper eats at the refilled dish (revision 3).
      const dish = "fixture.snack-dish";
      const revisions = () =>
        json<number[]>(
          owner,
          `SELECT json_agg((payload->>'revision')::int ORDER BY (payload->>'revision')::int)
             FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'
              AND payload->'proposition'->>'subject' = '${dish}'
              AND payload->'proposition'->>'object' = '${KEEPER}'`,
        );
      expect(await revisions()).toBeNull();
      let meal = 0;
      const eat = async (quantity: number) =>
        (
          await owner.submit({
            ...advanceCommand(
              owner.world,
              `dish-${(meal += 1)}`,
              0n,
              await partitionRevision(owner),
            ),
            type: "resource.consume",
            payload: {
              schemaVersion: 1,
              consumerId: KEEPER,
              objectId: dish,
              kind: "food",
              quantity,
            },
          })
        ).status === 200;
      /** Eats one unit at the dish, advancing until it holds food; then settles the meal. */
      const eatOne = async () => {
        for (let tries = 0; !(await eat(1)); tries += 1) {
          expect(tries).toBeLessThan(20);
          await advance(owner);
        }
        await advance(owner, 1n);
      };
      await eatOne();
      expect(await revisions()).toEqual([1]);
      let emptied = false;
      for (let quantity = 8; !emptied && quantity >= 1; quantity -= 1)
        emptied = await eat(quantity);
      expect(emptied).toBe(true);
      await advance(owner, 1n);
      expect(await revisions()).toEqual([1, 2]);
      await eatOne();
      expect(await revisions()).toEqual([1, 2, 3]);
      beliefId = await owner.sql(
        `SELECT payload->>'beliefId' FROM clockgrove.cognitive_events
          WHERE event_type = 'BeliefRevised' AND payload->'proposition'->>'subject' = '${dish}'
            AND payload->'proposition'->>'object' = '${KEEPER}' LIMIT 1`,
      );
      history = await decisionReading(owner, 3);
      const chain = await chainOf(owner, 3);
      // The decision also read the keeper's trash-can belief; its walk is the snack dish's and that.
      const response = await inspect(owner, history);
      const { revisions: walked, ...page } = (response.body as { revisions: Row[] }) ?? {};
      const { revisions: _, ...expected } = available(history, 0, chain).body;
      expect([response.status, page]).toEqual([200, expected]);
      expect(walked.filter((revision) => revision.beliefId === beliefId)).toEqual(chain);
      expect(
        chain.map(({ revision, read, payload }) => [
          revision,
          read,
          payload.evidence,
          payload.confidence,
          payload.status,
        ]),
      ).toEqual([
        [3, true, "supports", 3500, "active"],
        [2, false, "contradicts", 2500, "contradicted"],
        [1, false, "supports", 7500, "active"],
      ]);
      // Revision 2 links to revision 1; each has its own episode, and revision 1's evidence (its
      // payload, episode, perceptions and their sources) is its stored rows in full.
      expect(chain.map(({ previousRevisionId }) => previousRevisionId)).toEqual([
        chain[1]?.eventId,
        chain[2]?.eventId,
        null,
      ]);
      expect(new Set(chain.map(({ episode }) => episode.episodeId)).size).toBe(3);
      expect(chain[2]?.episode.perceptions.length).toBeGreaterThan(0);
      const historicalWire = await owner.fetch(
        new Request(new URL("/v1/runtime/decision-cognition", await owner.origin()), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await owner.token()}`,
          },
          body: JSON.stringify({ version: 1, ...owner.scope, ...history, page: 1 }),
        }),
      );
      expect(historicalWire.status).toBe(200);
      expect(await historicalWire.text()).toBe(
        `{"version":1,"status":"available","privacyClass":"private_cognition","commandId":${JSON.stringify(history.commandId)},"draftIndex":${history.draftIndex},"objectId":"fixture.keeper","page":1,"pageSize":64,"nextPage":null,"revisions":[]}`,
      );
      expect(await inspect(owner, { commandId: "advance-1", draftIndex: 0 })).toEqual({
        status: 404,
        body: { error: "decision_not_found" },
      });
    });
  },
  300_000,
);

// Draft indexes of the seeded read records: past any draft the fixture's commands give.
const BRANCH_DRAFT = 1000;
const PAGED_DRAFT = 1001;
const LIVE_DRAFT = 1002;

/** A belief revision event ID (`belief-revision:` and 64 hex digits) for a seeded row. */
const revisionId = (seed: string) =>
  `'belief-revision:' || encode(sha256('${seed}'::bytea), 'hex')`;

/**
 * Seeds, as the database owner, a copy of the stored row `from` with `payload`, on `timelineId`,
 * at the keeper's next actor sequence there.
 */
const seedRow = (from: string, eventId: string, timelineId: string, payload: string) => `
  CREATE TEMP TABLE seeded AS
    SELECT * FROM clockgrove.cognitive_events WHERE event_id = ${from};
  UPDATE seeded SET event_id = ${eventId}, timeline_id = '${timelineId}', payload = ${payload},
    actor_sequence = 1 + coalesce((SELECT max(actor_sequence) FROM clockgrove.cognitive_events
                        WHERE timeline_id = '${timelineId}' AND actor_id = '${KEEPER}'), 0);
  INSERT INTO clockgrove.cognitive_events SELECT * FROM seeded;
  DROP TABLE seeded;`;

/**
 * Seeds a copy of the `history` decision's read record as its command's draft `draftIndex` (the
 * record cites the command's authority decision), its document `document`.
 */
const seedRecord = (draftIndex: number, timelineId: string, document: string) => `
  CREATE TEMP TABLE seeded AS SELECT * FROM clockgrove.decision_cognition_reads
   WHERE command_id = '${history.commandId}' AND draft_index = ${history.draftIndex};
  UPDATE seeded SET draft_index = ${draftIndex}, timeline_id = '${timelineId}',
    document = ${document};
  INSERT INTO clockgrove.decision_cognition_reads SELECT * FROM seeded;
  DROP TABLE seeded;`;

/**
 * The `history` decision's read document as a SQL literal, its reads mapped by `reads`. The decision
 * also read the keeper's other beliefs (the trash can's); a seeded record keeps only the snack-dish
 * belief's ref among them, so its walk is that belief's.
 */
async function historyDocument(
  owner: NativeWorldOwner,
  reads: (dish: { ref: string }, others: { ref: string }[]) => { ref: string }[],
) {
  const { decodeCanonicalNode, encodeCanonicalNode } = await import("@clockgrove/application");
  const document = decodeCanonicalNode(
    await json(
      owner,
      `SELECT document FROM clockgrove.decision_cognition_reads
        WHERE command_id = '${history.commandId}' AND draft_index = ${history.draftIndex}`,
    ),
  ) as { reads: { ref: string }[] };
  const dish = document.reads.find(({ ref }) => ref === `learned:${beliefId}@3`);
  expect(dish).toBeDefined();
  const others = document.reads.filter(({ ref }) => !ref.startsWith("learned:"));
  const seeded = encodeCanonicalNode({ ...document, reads: reads(dish ?? { ref: "" }, others) });
  return `'${JSON.stringify(seeded).replaceAll("'", "''")}'::jsonb`;
}

fixtureIt(
  "walks a branch decision back into the revisions the branch inherits, up to its fork cut",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const live = owner.scope.timelineId;
      const why = () =>
        owner.request("/v1/runtime/why", {
          version: 1,
          ...owner.scope,
          commandId: history.commandId,
        });
      const liveWhy = await why();
      expect(liveWhy.status, JSON.stringify(liveWhy.body)).toBe(200);
      const { branchTimelineId: branch } = await forkAsAuthor(owner, "fork-cognition");
      const decision = { commandId: history.commandId, draftIndex: BRANCH_DRAFT };
      // A physical fork pin alone cannot authorize this private recorded decision.
      const denied = { status: 403, body: { error: "authorization_refused" } };
      expect(await inspect(owner, decision, undefined, branch)).toEqual(denied);
      // The keeper may have eaten at the refilled dish again since the history decision: the
      // branch inherits every revision of the belief up to its cut, the latest of them `latest`.
      const latest = Number(
        await owner.sql(
          `SELECT max((payload->>'revision')::int) FROM clockgrove.cognitive_events
            WHERE event_type = 'BeliefRevised' AND payload->>'beliefId' = '${beliefId}'`,
        ),
      );
      const next = latest + 1;
      const parentEventId = beliefRevisionId(beliefId, live, next);
      const branchEventId = beliefRevisionId(beliefId, branch, next);
      const last = `(SELECT event_id FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'
                       AND payload->>'beliefId' = '${beliefId}' AND (payload->>'revision')::int = ${latest})`;
      const following = `jsonb_set(jsonb_set(payload, '{revision}', '${next}'), '{previousRevisionId}', to_jsonb(${last}))`;
      // The parent's revision `next` is past the branch's cut; the branch's own revision `next`
      // cites the parent's revision `latest`, which the branch inherits.
      await owner.sql(seedRow(last, `'${parentEventId}'`, live, following));
      // The branch's first partition, which its read record names, and the inspector's membership
      // there copy the parent's.
      await owner.sql(`
        CREATE TEMP TABLE heads AS SELECT * FROM clockgrove.timeline_partitions WHERE timeline_id = '${live}';
        UPDATE heads SET timeline_id = '${branch}';
        INSERT INTO clockgrove.timeline_partitions SELECT * FROM heads;
        CREATE TEMP TABLE states AS SELECT * FROM clockgrove.partition_states WHERE timeline_id = '${live}';
        UPDATE states SET timeline_id = '${branch}';
        INSERT INTO clockgrove.partition_states SELECT * FROM states;
        CREATE TEMP TABLE members AS SELECT * FROM clockgrove.world_memberships
         WHERE timeline_id = '${live}' AND revoked_at IS NULL;
        UPDATE members SET timeline_id = '${branch}', membership_id = membership_id || '-branch';
        INSERT INTO clockgrove.world_memberships SELECT * FROM members;`);
      const branchBelief = `jsonb_set(${following}, '{confidence}', to_jsonb(((payload->>'confidence')::int + 1) % 10001))`;
      await owner.sql(seedRow(last, `'${branchEventId}'`, branch, branchBelief));
      // Both recorded reads cite the same stable belief ID and revision number. Each
      // inspector must resolve the revision event on its own timeline.
      const reads = await historyDocument(owner, (dish, others) => [
        { ...dish, ref: `learned:${beliefId}@${next}` },
        ...others,
      ]);
      await owner.sql(seedRecord(LIVE_DRAFT, live, reads));
      await owner.sql(seedRecord(BRANCH_DRAFT, branch, reads));
      const response = await inspect(owner, decision, undefined, branch);
      const branchRow = await json<Row>(
        owner,
        `SELECT json_build_object('eventId', event_id, 'payload', payload)
           FROM clockgrove.cognitive_events WHERE event_id = '${branchEventId}'`,
      );
      const inherited = (await chainOf(owner, latest)).map((revision) => ({
        ...revision,
        ref: `learned:${beliefId}@${next}`,
        read: false,
      }));
      expect(response.status).toBe(200);
      const { revisions } = response.body as { revisions: Row[] };
      expect(revisions.map(({ eventId, revision, read }) => [eventId, revision, read])).toEqual([
        [branchRow.eventId, next, true],
        ...inherited.map(({ eventId, revision }) => [eventId, revision, false]),
      ]);
      expect(revisions[0]?.payload).toEqual(branchRow.payload);
      expect(revisions.slice(1)).toEqual(inherited);

      const liveRead = await inspect(owner, {
        commandId: history.commandId,
        draftIndex: LIVE_DRAFT,
      });
      expect(liveRead.status, JSON.stringify(liveRead.body)).toBe(200);
      const liveRevisions = (liveRead.body as { revisions: Row[] }).revisions;
      expect(parentEventId).not.toBe(branchRow.eventId);
      expect(liveRevisions.map((row) => row.eventId)).toEqual([
        parentEventId,
        ...inherited.map((row) => row.eventId),
      ]);
      expect(liveRevisions.slice(1)).toEqual(inherited);
      expect(await why()).toEqual(liveWhy);

      // Index the fixture's two revisions through the same journal projection the perception
      // writer uses. Their contents differ, so the assembled manifest identifies its source.
      const indexed = JSON.parse(
        await owner.sql(`WITH indexed AS (
        INSERT INTO clockgrove.cognitive_search
          (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
           revision,epistemic,content,byte_length,source_hash,principal_id)
        SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
           revision,epistemic,content,byte_length,source_hash,principal_id
        FROM clockgrove.cognitive_search_journal WHERE event_id IN ('${parentEventId}','${branchEventId}')
        RETURNING timeline_id,source_hash)
        SELECT json_object_agg(timeline_id,source_hash) FROM indexed`),
      ) as Record<string, string>;
      expect(indexed[live]).toMatch(/^[0-9a-f]{64}$/u);
      expect(indexed[branch]).toMatch(/^[0-9a-f]{64}$/u);
      expect(indexed[live]).not.toBe(indexed[branch]);
      await owner.sql(
        ceiling(["public_scene", "conversation", "private_cognition", "operator_evidence"]) +
          ` WHERE timeline_id = '${live}' AND principal_id = 'principal-runtime'`,
      );
      const post = async (path: string, fields: object) => {
        const result = await owner.request(path, { version: 1, ...owner.scope, ...fields });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      const { sessionId } = decodeConversationSession(
        await post("/v1/runtime/conversations/create", { actorId: KEEPER }),
      );
      await post("/v1/runtime/talk", {
        sessionId,
        messageId: "timeline-memory",
        text: "snack",
      });
      const context = (await post("/v1/runtime/context/inspect", {
        sessionId,
        turn: 1,
      })) as ContextInspection;
      expect(context.reassembledHash).toBe(context.manifest.manifestHash);
      const snackBeliefs = context.manifest.entries.filter(
        (entry) => entry.sourceId === beliefId && entry.source === "belief",
      );
      // The fixture's meal-beliefs disclosure policy withholds the ranked live memory.
      expect(snackBeliefs).toMatchObject([
        {
          version: next,
          sourceHash: indexed[live],
          rank: { position: 1 },
          decision: "excluded",
          rule: "disclosure_withheld",
          policyRule: "meal-beliefs",
        },
      ]);
      const local = ` WHERE timeline_id = '${branch}'`;
      await owner.sql(ceiling(["public_scene"]) + local);
      expect(await inspect(owner, decision, undefined, branch)).toEqual({
        status: 200,
        body: { version: 1, status: "withheld" },
      });
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:world-inspect')" +
          local,
      );
      expect(await inspect(owner, decision, undefined, branch)).toEqual(denied);
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-inspect'), revoked_at = now()" +
          local,
      );
      expect(await inspect(owner, decision, undefined, branch)).toEqual(denied);
    });
  },
  300_000,
);

fixtureIt(
  "pages a long walk: at most 64 revisions a page, cut inside one belief's history",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const live = owner.scope.timelineId;
      // A second belief of the keeper with 70 revisions, each citing the one before.
      const seeded = `belief:${"5".repeat(64)}`;
      const first = `(SELECT event_id FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'
                       AND payload->>'beliefId' = '${beliefId}' AND (payload->>'revision')::int = 1)`;
      for (let revision = 1; revision <= 70; revision += 1) {
        const previous =
          revision === 1 ? "'null'::jsonb" : `to_jsonb(${revisionId(`seed-${revision - 1}`)})`;
        await owner.sql(
          seedRow(
            first,
            revisionId(`seed-${revision}`),
            live,
            `jsonb_set(jsonb_set(jsonb_set(payload, '{beliefId}', '"${seeded}"'),
               '{revision}', '${revision}'), '{previousRevisionId}', ${previous})`,
          ),
        );
      }
      // A decision that read it at 70, then the keeper's belief at 3: 73 revisions in the walk.
      const paged = await historyDocument(owner, (dish, others) => [
        { ...dish, ref: `learned:${seeded}@70` },
        dish,
        ...others,
      ]);
      await owner.sql(seedRecord(PAGED_DRAFT, live, paged));
      const decision = { commandId: history.commandId, draftIndex: PAGED_DRAFT };
      const pages = [];
      for (let page = 0; page <= 2; page += 1) pages.push(await inspect(owner, decision, page));
      const walk = (response: { body: unknown }) => {
        const body = response.body as { page: number; nextPage: number | null; revisions: Row[] };
        return {
          page: body.page,
          nextPage: body.nextPage,
          revisions: body.revisions.map(({ beliefId: id, revision, read: isRead }) => [
            id === seeded ? "seeded" : "keeper",
            revision,
            isRead,
          ]),
        };
      };
      const seededWalk = (from: number, to: number) =>
        Array.from({ length: from - to + 1 }, (_, index) => [
          "seeded",
          from - index,
          from - index === 70,
        ]);
      expect(pages.map(({ status }) => status)).toEqual([200, 200, 200]);
      expect(pages.map(walk)).toEqual([
        { page: 0, nextPage: 1, revisions: seededWalk(70, 7) },
        {
          page: 1,
          nextPage: null,
          revisions: [
            ...seededWalk(6, 1),
            ["keeper", 3, true],
            ["keeper", 2, false],
            ["keeper", 1, false],
          ],
        },
        { page: 2, nextPage: null, revisions: [] },
      ]);
      // The page boundary falls inside the seeded walk: page 1 starts at the revision page 0's
      // last one cites, and every seeded revision is its stored row.
      const [zero, one] = pages.map(({ body }) => (body as { revisions: Row[] }).revisions);
      expect(zero?.at(-1)?.previousRevisionId).toBe(one?.[0]?.eventId);
      const stored = await json<string[]>(
        owner,
        `SELECT json_agg(event_id ORDER BY (payload->>'revision')::int DESC)
           FROM clockgrove.cognitive_events WHERE payload->>'beliefId' = '${seeded}'`,
      );
      expect([...(zero ?? []), ...(one ?? []).slice(0, 6)].map(({ eventId }) => eventId)).toEqual(
        stored,
      );
    });
  },
  300_000,
);

fixtureIt(
  "withholds and audits belief and policy reads without the required authority and excludes inaccessible episodes from later decisions",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(ceiling(["public_scene", "operator_evidence"]));
      for (const decision of [history, policyDecision]) {
        expect(await inspect(owner, decision)).toEqual({
          status: 200,
          body: { version: 1, status: "withheld" },
        });
      }
      const grant = (change: string) =>
        owner.sql(`UPDATE clockgrove.world_memberships SET grants = ${change}`);
      await grant("array_remove(grants, 'runtime:world-inspect')");
      for (const decision of [history, policyDecision]) {
        expect(await inspect(owner, decision)).toEqual({
          status: 403,
          body: { error: "authorization_refused" },
        });
      }
      const entry = (decision: Decision) =>
        JSON.stringify([decision.commandId, decision.draftIndex]);
      const audit = `SELECT string_agg(entry_id || ' ' || decision || ' ' || reason_code, ', ' ORDER BY access_id)
                       FROM clockgrove.inspector_accesses WHERE subject = 'decision-cognition'`;
      expect(await owner.sql(audit)).toBe(
        [
          `${entry(changed)} allow served`,
          `${entry(policyDecision)} allow served`,
          `${entry(history)} allow served`,
          `${entry(history)} allow served`,
          '["advance-1",0] allow not-found',
          `${entry({ commandId: history.commandId, draftIndex: BRANCH_DRAFT })} deny world-participation-absent`,
          `${entry({ commandId: history.commandId, draftIndex: BRANCH_DRAFT })} allow served`,
          `${entry({ commandId: history.commandId, draftIndex: LIVE_DRAFT })} allow served`,
          ...[
            "allow withheld",
            "deny runtime-grant-missing",
            "deny world-participation-absent",
          ].map(
            (outcome) =>
              `${entry({ commandId: history.commandId, draftIndex: BRANCH_DRAFT })} ${outcome}`,
          ),
          ...[0, 1, 2].map(
            () =>
              `${entry({ commandId: history.commandId, draftIndex: PAGED_DRAFT })} allow served`,
          ),
          `${entry(history)} allow withheld`,
          `${entry(policyDecision)} allow withheld`,
          `${entry(history)} deny runtime-grant-missing`,
          `${entry(policyDecision)} deny runtime-grant-missing`,
        ].join(", "),
      );

      const retained = await chainOf(owner, 3);
      const fadingEpisode = retained[2]!.episode.episodeId;
      const episodeRead = (commandId: string) =>
        json<boolean>(
          owner,
          `SELECT EXISTS (
          SELECT 1 FROM clockgrove.decision_cognition_reads
           WHERE command_id = '${commandId}' AND object_id = '${KEEPER}'
             AND document::text LIKE '%learned:${fadingEpisode}%')`,
        );
      let beforeFade = "";
      for (let tries = 0; tries < 20; tries += 1) {
        beforeFade = await advance(owner);
        if (await episodeRead(beforeFade)) break;
      }
      expect(await episodeRead(beforeFade)).toBe(true);
      await owner.sql(`
        CREATE TEMP TABLE fading AS SELECT * FROM clockgrove.cognitive_events
         WHERE event_type = 'EpisodeRecorded' AND payload->>'episodeId' = '${fadingEpisode}' LIMIT 1;
        UPDATE fading SET event_id = 'accessibility-inspection-test', event_type = 'EpisodeAccessibilityChanged',
          schema_version = 1, actor_sequence = 1 + (SELECT max(actor_sequence)
            FROM clockgrove.cognitive_events WHERE actor_id = fading.actor_id AND timeline_id = fading.timeline_id),
          payload = jsonb_build_object('episodeId', payload->>'episodeId', 'accessibility', 'inaccessible',
            'consolidationId', 'consolidation-inspection-test', 'simulationTime', simulation_time,
            'provenance', payload->'provenance');
        UPDATE fading SET payload_hash = 'sha256:' || encode(sha256(convert_to(payload::text, 'UTF8')), 'hex');
        INSERT INTO clockgrove.cognitive_events SELECT * FROM fading;
        DROP TABLE fading;
      `);
      await grant("array_append(grants, 'runtime:world-inspect')");
      await owner.sql(ceiling(["public_scene", "private_cognition", "operator_evidence"]));
      const faded = await inspect(owner, history);
      expect(faded.status).toBe(200);
      expect(
        (
          faded.body as { revisions: { episode: { episodeId: string; accessibility?: string } }[] }
        ).revisions
          .filter(({ episode }) => episode.episodeId === fadingEpisode)
          .map(({ episode }) => episode.accessibility),
      ).toEqual(["inaccessible"]);
      expect(
        (faded.body as { revisions: { episode: object & { episodeId: string } }[] }).revisions.find(
          ({ episode }) => episode.episodeId === fadingEpisode,
        )?.episode,
      ).toEqual({ ...retained[2]!.episode, accessibility: "inaccessible" });

      let afterFade = "";
      let decisionCount = 0;
      for (let tries = 0; tries < 20 && decisionCount === 0; tries += 1) {
        afterFade = await advance(owner);
        decisionCount = await json<number>(
          owner,
          `SELECT count(*)::int
          FROM clockgrove.decision_cognition_reads
         WHERE command_id = '${afterFade}' AND object_id = '${KEEPER}'`,
        );
      }
      expect(decisionCount).toBeGreaterThan(0);
      expect(await episodeRead(afterFade)).toBe(false);

      // The inspector limit (300 accesses per principal and tenant an hour, migration 0028) applies.
      const rows = "SELECT count(*) FROM clockgrove.inspector_accesses";
      const { tenantId, worldId, timelineId, spaceId } = owner.scope;
      await owner.sql(
        `INSERT INTO clockgrove.inspector_accesses (tenant_id, principal_id, world_id, timeline_id, space_id, command_id, decision, reason_code)
         SELECT '${tenantId}', 'principal-runtime', '${worldId}', '${timelineId}', '${spaceId}', 'filler', 'allow', 'served'
           FROM generate_series(1, 300 - (${rows}))`,
      );
      expect(await inspect(owner, history)).toEqual({
        status: 429,
        body: { error: "inspection_rate_limited" },
      });
      expect(await owner.sql(rows)).toBe("300");
    });
  },
  120_000,
);
