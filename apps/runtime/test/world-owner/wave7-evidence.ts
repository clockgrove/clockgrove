import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeCanonicalNode, type ForkManifest, forkManifestHash } from "@clockgrove/application";

/** Native receipts contain hashes and typed evidence, never credentials or conversation text. */
export async function recordWave7Evidence(
  sql: (statement: string) => Promise<string>,
  file: string,
  name: string,
  completed: boolean,
  genesis: object,
): Promise<void> {
  const directory = process.env.CLOCKGROVE_WAVE7_NATIVE_EVIDENCE;
  if (!directory) return;
  const rows = JSON.parse(
    await sql(`SELECT jsonb_build_object(
    'forks', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'hash',manifest_hash,'manifest',manifest) ORDER BY branch_timeline_id),'[]')
      FROM clockgrove.fork_manifests),
    'birthStreams', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'timelineId',timeline_id,'name',stream_name,'algorithm',algorithm,
      'algorithmVersion',algorithm_version,'draws',draws::text,'state',state_words)),'[]')
      FROM clockgrove_birth.birth_random_streams),
    'birthStates', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'timelineId',timeline_id,'stateSchemaVersion',state_schema_version,
      'seedProjectionHash',seed_projection_hash)),'[]') FROM clockgrove_birth.world_birth_states),
    'packArtifacts', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'packId',pack_id,'version',pack_version,'contentHash',content_hash,
      'buildToolVersion',build_tool_version,'engineCompatibility',engine_compatibility,
      'resourceManifestHash',resource_manifest_hash,'migrationSetHash',migration_set_hash)),'[]')
      FROM clockgrove_birth.pack_artifacts),
    'installations', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'installationId',installation_id,'caseId',case_id,
      'packId',pack_id,'version',pack_version,'contentHash',content_hash)),'[]')
      FROM clockgrove_birth.pack_installations),
    'compilations', (SELECT coalesce(jsonb_agg((event->>'compilation')::jsonb),'[]')
      FROM clockgrove.authoring_workflow_transitions WHERE event ? 'compilation'),
    'promotions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'promotionId',p.promotion_id,'branchTimelineId',p.branch_timeline_id,
      'commandIds',p.command_ids,'decision',d.inputs->'promotion',
      'receipts',(SELECT jsonb_agg(jsonb_build_object('commandId',r.command_id,'status',r.status))
        FROM clockgrove.command_receipts r WHERE r.tenant_id=p.tenant_id AND r.command_id=ANY(p.command_ids)),
      'events',(SELECT coalesce(jsonb_agg(e.event_id),'[]') FROM clockgrove.events e
        WHERE e.tenant_id=p.tenant_id AND e.command_id=ANY(p.command_ids)))),'[]')
      FROM clockgrove.promotions p JOIN clockgrove.authority_decisions d
        USING (tenant_id,authority_decision_id)),
    'costs', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'runId',s.run_id,'sessionId',r.session_id,'timelineId',r.timeline_id,
      'kind',s.kind,'status',s.status,'costMicrousd',s.cost_microusd,
      'inputTokens',s.input_tokens,'outputTokens',s.output_tokens)),'[]')
      FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING (tenant_id,run_id)),
    'usage', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'timelineId',timeline_id,'runId',run_id,'category',category,'status',status,
      'outcome',outcome_code,'quantities',quantities)),'[]')
      FROM clockgrove.usage_events),
    'denials', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'reason',reason_code)),'[]') FROM clockgrove.preview_model_binding_denials)
  )::text`),
  );
  for (const fork of rows.forks as { hash: string; manifest: ForkManifest }[])
    assert.equal(forkManifestHash(fork.manifest), fork.hash, "native fork manifest hash mismatch");
  rows.compilations = rows.compilations.map(
    (compilation: { changeset?: unknown; evidence: unknown }) => ({
      evidence: compilation.evidence,
      compiler:
        compilation.changeset === undefined
          ? null
          : (decodeCanonicalNode(compilation.changeset) as { compiler: unknown }).compiler,
    }),
  );
  await writeFile(
    path.join(directory, `${randomUUID()}.provenance.json`),
    JSON.stringify({ file, name, completed, genesis, ...rows }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}
