import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type CommandEnvelope,
  type DecisionCognitionView,
  decodeRecordedWhy,
} from "@clockgrove/contracts";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { expect } from "vitest";
import type { NativeWorldOwner } from "./native-harness.js";

const kit = "fixture.keeper";
const porch = "fixture.porch";

export async function nextKitDecision(owner: NativeWorldOwner) {
  const due = await owner.sql(`SELECT due_at::text FROM clockgrove.partition_schedules
    WHERE status='pending' AND kind='world.decision' AND tie_break_key='fixture.keeper' ORDER BY due_at LIMIT 1`);
  expect(due).toMatch(/^\d+$/u);
  return BigInt(due);
}

interface ShelterWitness {
  beliefId: string;
  beliefEventId: string;
  episodeId: string;
  perceptionId: string;
  previousRevisionId: string | null;
  revision: number;
  sourceEventId: string;
  sourceEventType: string;
  confidence: number;
}

export async function readKitChoice(
  owner: NativeWorldOwner,
  commandId: string,
  due: bigint,
  witnesses: ShelterWitness[],
) {
  const request = { version: 1, ...owner.scope, commandId };
  const scope = owner.scope;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  const parameters = [tenantId, worldId, timelineId, spaceId, "principal-runtime"];
  const member = `WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND principal_id=$5`;
  const ceiling = (categories: string[]) =>
    JSON.stringify({ version: 1, allowedCategories: categories });
  await owner.withSqlClient((client) =>
    client.query(
      `UPDATE clockgrove.world_memberships
    SET grants=ARRAY(SELECT DISTINCT unnest(grants||ARRAY['runtime:world-inspect','runtime:world-observe'])),privacy_ceiling=$6::jsonb ${member}`,
      [
        ...parameters,
        ceiling(["public_scene", "private_cognition", "operator_evidence", "conversation"]),
      ],
    ),
  );
  const why = await owner.request("/v1/runtime/why", request);
  expect(why.status).toBe(200);
  const view = decodeRecordedWhy(why.body);
  expect(view.commandId).toBe(commandId);
  const choices = view.traces.drafts.filter(
    (row) => row.objectId === kit && row.simulationTime === String(due),
  );
  expect(choices).toHaveLength(1);
  const choice = choices[0]!;
  const detail = { ...request, draftIndex: choice.draftIndex };
  const authorized = await owner.request("/v1/runtime/decision-cognition", detail);
  expect(authorized.status).toBe(200);
  const privateView = authorized.body as DecisionCognitionView;
  if (privateView.status !== "available") throw new Error("kit decision cognition was unavailable");
  expect(privateView).toMatchObject({
    commandId,
    draftIndex: choice.draftIndex,
    objectId: kit,
    privacyClass: "private_cognition",
    nextPage: null,
  });
  expect(privateView.revisions).toHaveLength(witnesses.length);
  const revisions = privateView.revisions.map((row, index) => {
    const expected = witnesses[index]!;
    expect(row).toMatchObject({
      beliefId: expected.beliefId,
      eventId: expected.beliefEventId,
      revision: expected.revision,
      read: index === 0,
      previousRevisionId: expected.previousRevisionId,
      payload: { confidence: expected.confidence },
      episode: {
        episodeId: expected.episodeId,
        perceptions: [
          {
            perceptionId: expected.perceptionId,
            source: { eventId: expected.sourceEventId, eventType: expected.sourceEventType },
          },
        ],
      },
    });
    return {
      eventId: row.eventId,
      beliefId: row.beliefId,
      revision: row.revision,
      read: row.read,
      source: row.episode.perceptions[0]!.source.eventId,
    };
  });
  await owner.withSqlClient((client) =>
    client.query(`UPDATE clockgrove.world_memberships SET privacy_ceiling=$6::jsonb ${member}`, [
      ...parameters,
      ceiling(["public_scene"]),
    ]),
  );
  const publicWhy = await owner.request("/v1/runtime/why", request);
  expect(publicWhy).toEqual(why);
  const serialized = JSON.stringify(publicWhy.body);
  for (const row of witnesses)
    for (const privateId of [row.beliefId, row.beliefEventId, row.episodeId, row.perceptionId])
      expect(serialized).not.toContain(privateId);
  const withheld = await owner.request("/v1/runtime/decision-cognition", detail);
  expect(withheld).toEqual({ status: 200, body: { version: 1, status: "withheld" } });
  await owner.withSqlClient((client) =>
    client.query(
      `UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect') ${member}`,
      parameters,
    ),
  );
  expect(await owner.request("/v1/runtime/why", request)).toEqual(why);
  const observeOnly = await owner.request("/v1/runtime/decision-cognition", detail);
  expect(observeOnly).toEqual({ status: 403, body: { error: "authorization_refused" } });
  const audits = await owner.withSqlClient(
    async (client) =>
      (
        await client.query(
          `SELECT decision,reason_code FROM clockgrove.inspector_accesses
     ${member} AND subject='decision-cognition' AND entry_id=$6 ORDER BY access_id`,
          [...parameters, JSON.stringify([commandId, choice.draftIndex])],
        )
      ).rows,
  );
  expect(audits).toEqual([
    { decision: "allow", reason_code: "served" },
    { decision: "allow", reason_code: "withheld" },
    { decision: "deny", reason_code: "runtime-grant-missing" },
  ]);
  const target = choice.candidates.find(
    (c) => c.action.kind === "seek-shelter" && c.action.targetObjectId === porch,
  );
  if (!target) throw new Error("the kit did not score the porch");
  return {
    commandId,
    draftIndex: choice.draftIndex,
    actor: kit,
    simulationTime: choice.simulationTime,
    selectedAction: choice.selectedAction,
    policy: choice.policyVersion,
    tier: choice.selectionTier,
    porch: target,
    candidates: choice.candidates,
    revisions,
    publicCognition: withheld.body,
    observeOnly: observeOnly.status,
    audits,
  };
}

/** Compare the world commands that actually committed, ignoring the naturally different optimistic revisions. */
export async function physicalHistory(owner: NativeWorldOwner) {
  const rows = await owner.withSqlClient(
    async (client) =>
      (
        await client.query(
          `SELECT convert_from(command_bytes,'UTF8') AS command FROM clockgrove.command_receipts
     WHERE tenant_id=$1 AND target_address->>'worldId'=$2 AND target_address->>'timelineId'=$3
       AND left(command_id,14)='source-lesson-' AND status='committed' ORDER BY committed_at,command_id`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId],
        )
      ).rows,
  );
  const commands = rows.map((row) => {
    const bytes = JSON.parse((row as { command: string }).command);
    const { command } = decodeCanonicalNode(bytes[1]) as {
      command: CommandEnvelope<string, unknown>;
    };
    const { commandId, type, target, payload, attribution } = command;
    return { commandId, type, target, payload, attribution };
  });
  expect(commands[0]?.commandId).toBe("source-lesson-move-holder");
  expect(commands.at(-1)?.commandId).toBe("source-lesson-next-kit-wake");
  return {
    count: commands.length,
    hash: sha256Hex(canonicalBytes(commands)),
    commandIds: commands.map((command) => command.commandId),
  };
}
