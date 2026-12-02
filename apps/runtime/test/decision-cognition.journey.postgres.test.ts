import { branchTimelineId, decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, connect } from "./world-fixture.js";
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
let history: Decision;
let beliefId = "";
let step = 0;
let at = 0n;

/** Advances six hours at a time until a keeper decision reads its belief at `revision`. */
async function decisionReading(owner: NativeWorldOwner, revision: number): Promise<Decision> {
  for (let tries = 0; tries < 20; tries += 1) {
    at += 21_600_000n;
    const commandId = `advance-${(step += 1)}`;
    expect((await owner.submit(advanceCommand(owner.world, commandId, at, null))).status).toBe(200);
    await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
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
  "walks a decision back through a contradicted revision to the first, in one page",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      // The keeper's own routine meal was revision 2. The keeper then empties the holder it
      // believes in (revision 3 contradicts); the household refills it and a decision reads 3.
      const subject = await owner.sql(
        `SELECT payload->'proposition'->>'subject' FROM clockgrove.cognitive_events
          WHERE event_type = 'BeliefRevised' AND payload->>'beliefId' = '${beliefId}' LIMIT 1`,
      );
      let emptied = 0;
      for (let quantity = 8; emptied === 0 && quantity >= 1; quantity -= 1) {
        const meal = {
          ...advanceCommand(owner.world, `empty-${quantity}`, 0n, await partitionRevision(owner)),
          type: "resource.consume",
          payload: {
            schemaVersion: 1,
            consumerId: KEEPER,
            objectId: subject,
            kind: "food",
            quantity,
          },
        };
        if ((await owner.submit(meal)).status === 200) emptied = quantity;
      }
      expect(emptied).toBeGreaterThan(0);
      history = await decisionReading(owner, 3);
      const chain = await chainOf(owner, 3);
      expect(await inspect(owner, history)).toEqual(available(history, 0, chain));
      expect(
        chain.map(({ revision, read, payload }) => [
          revision,
          read,
          payload.evidence,
          payload.confidence,
          payload.status,
        ]),
      ).toEqual([
        [3, true, "contradicts", 3500, "weakened"],
        [2, false, "supports", 8500, "active"],
        [1, false, "supports", 7500, "active"],
      ]);
      expect(chain.map(({ previousRevisionId }) => previousRevisionId)).toEqual([
        chain[1]?.eventId,
        chain[2]?.eventId,
        null,
      ]);
      expect(new Set(chain.map(({ episode }) => episode.episodeId)).size).toBe(3);
      expect(await inspect(owner, history, 1)).toEqual(available(history, 1, []));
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

/** Forks the live timeline as the world member holding runtime:world-author. */
async function fork(owner: NativeWorldOwner, forkRequestId: string) {
  const member = JSON.parse(
    await owner.sql(
      `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, roles, grants, privacy_ceiling
         FROM clockgrove.world_memberships
        WHERE world_id = '${owner.scope.worldId}' AND revoked_at IS NULL
          AND 'runtime:world-author' = ANY(grants) ORDER BY principal_id LIMIT 1) m`,
    ),
  );
  const request = decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });
  const context = constructTrustedExecutionContext({
    version: 1,
    tenantId: owner.scope.tenantId,
    principalId: member.principal_id,
    worldMembershipId: member.membership_id,
    worldId: owner.scope.worldId,
    timelineId: owner.scope.timelineId,
    roles: member.roles,
    grants: member.grants,
    privacyCeiling: member.privacy_ceiling,
    correlationId: forkRequestId,
    requestId: forkRequestId,
    codeVersion: "test",
    protocolVersion: 1,
  });
  const client = connect(owner.fixture.environment);
  try {
    const forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    await forks.fork(context, request);
    return branchTimelineId(request);
  } finally {
    await client.close();
  }
}

fixtureIt(
  "walks a branch decision back into the revisions the branch inherits, up to its fork cut",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const live = owner.scope.timelineId;
      const branch = await fork(owner, "fork-cognition");
      const third = `(SELECT event_id FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'
                       AND payload->>'beliefId' = '${beliefId}' AND (payload->>'revision')::int = 3)`;
      const fourth = `jsonb_set(jsonb_set(payload, '{revision}', '4'), '{previousRevisionId}', to_jsonb(${third}))`;
      // The parent's revision 4 is past the branch's cut; the branch's own revision 4 cites the
      // parent's revision 3, which the branch inherits.
      await owner.sql(seedRow(third, revisionId("parent-4"), live, fourth));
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
      await owner.sql(seedRow(third, revisionId("branch-4"), branch, fourth));
      await owner.sql(
        seedRecord(
          BRANCH_DRAFT,
          branch,
          `replace(document::text, '${beliefId}@3', '${beliefId}@4')::jsonb`,
        ),
      );
      const decision = { commandId: history.commandId, draftIndex: BRANCH_DRAFT };
      const response = await inspect(owner, decision, undefined, branch);
      const branchRow = await json<Row>(
        owner,
        `SELECT json_build_object('eventId', event_id, 'payload', payload)
           FROM clockgrove.cognitive_events WHERE event_id = ${revisionId("branch-4")}`,
      );
      const inherited = (await chainOf(owner, 3)).map((revision) => ({
        ...revision,
        ref: `learned:${beliefId}@4`,
        read: false,
      }));
      expect(response.status).toBe(200);
      const { revisions } = response.body as { revisions: Row[] };
      expect(revisions.map(({ eventId, revision, read }) => [eventId, revision, read])).toEqual([
        [branchRow.eventId, 4, true],
        ...inherited.map(({ eventId, revision }) => [eventId, revision, false]),
      ]);
      expect(revisions[0]?.payload).toEqual(branchRow.payload);
      expect(revisions.slice(1)).toEqual(inherited);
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
      const { decodeCanonicalNode, encodeCanonicalNode } = await import("@clockgrove/application");
      const document = decodeCanonicalNode(
        await json(
          owner,
          `SELECT document FROM clockgrove.decision_cognition_reads
            WHERE command_id = '${history.commandId}' AND draft_index = ${history.draftIndex}`,
        ),
      ) as { reads: { ref: string }[] };
      const read = document.reads.find(({ ref }) => ref === `learned:${beliefId}@3`);
      expect(read).toBeDefined();
      const paged = encodeCanonicalNode({
        ...document,
        reads: [{ ...read, ref: `learned:${seeded}@70` }, ...document.reads],
      });
      await owner.sql(
        seedRecord(PAGED_DRAFT, live, `'${JSON.stringify(paged).replaceAll("'", "''")}'::jsonb`),
      );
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
  "withholds the chain without private cognition, refuses it without the grant, and audits each",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(ceiling(["public_scene", "operator_evidence"]));
      expect(await inspect(owner, history)).toEqual({
        status: 200,
        body: { version: 1, status: "withheld" },
      });
      const grant = (change: string) =>
        owner.sql(`UPDATE clockgrove.world_memberships SET grants = ${change}`);
      await grant("array_remove(grants, 'runtime:world-inspect')");
      expect(await inspect(owner, history)).toEqual({
        status: 403,
        body: { error: "authorization_refused" },
      });
      const entry = (decision: Decision) =>
        JSON.stringify([decision.commandId, decision.draftIndex]);
      const audit = `SELECT string_agg(entry_id || ' ' || decision || ' ' || reason_code, ', ' ORDER BY access_id)
                       FROM clockgrove.inspector_accesses WHERE subject = 'decision-cognition'`;
      expect(await owner.sql(audit)).toBe(
        [
          `${entry(changed)} allow served`,
          `${entry(history)} allow served`,
          `${entry(history)} allow served`,
          '["advance-1",0] allow not-found',
          `${entry({ commandId: history.commandId, draftIndex: BRANCH_DRAFT })} allow served`,
          ...[0, 1, 2].map(
            () =>
              `${entry({ commandId: history.commandId, draftIndex: PAGED_DRAFT })} allow served`,
          ),
          `${entry(history)} allow served`,
          `${entry(history)} deny runtime-grant-missing`,
        ].join(", "),
      );

      // The inspector limit (300 accesses per principal and tenant an hour, migration 0028) applies.
      await grant("array_append(grants, 'runtime:world-inspect')");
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
