/** Give each synthetic observation its own episode and no source words or speaker.
 * Two surviving arrivals precede a full page of forgotten arrivals. Speech fills the live search window. */
export function busyResident(kind: "arrivals" | "speech") {
  const [actor, command, count] =
    kind === "arrivals" ? ["beacon.master", "join", 66] : ["beacon.pilot", "secret", 640];
  return `CREATE TEMP TABLE busy AS SELECT c.* FROM clockgrove.cognitive_events c
        WHERE actor_id='${actor}' AND command_id='${command}' AND event_type IN ('EpisodeRecorded','PerceptionRecorded')
          AND payload->>'sourceEventType'='${kind === "arrivals" ? "VisitorTransition" : "VisitorSpeech"}';
        WITH seed AS (DELETE FROM busy RETURNING *),
        copies AS (SELECT c.*, n, event_type='EpisodeRecorded' AS episode FROM seed c CROSS JOIN generate_series(1,${count}) n)
        INSERT INTO busy SELECT tenant_id,world_id,timeline_id,actor_id,
          (SELECT max(actor_sequence) FROM clockgrove.cognitive_events)+2*n+episode::int,
          CASE WHEN episode THEN 'busy-' ELSE 'sight-' END||n,event_type,schema_version,
          simulation_time,recorded_at,privacy_class,
          replace(replace(replace(replace(payload::text,payload->>'sourceEventId','line-'||n),
            coalesce(payload#>>'{perceptionIds,0}',payload->>'perceptionId'),'sight-'||n),
            coalesce(payload->>'episodeId','unused'),'busy-'||n),
            'beacon.hall',CASE WHEN n=2 AND ${count}=66 THEN 'beacon.gallery' ELSE 'beacon.hall' END)::jsonb,
          payload_hash,principal_id,command_id,authority_decision_id FROM copies;
        ${
          kind === "arrivals"
            ? `CREATE TEMP TABLE fading AS SELECT * FROM busy
          WHERE event_type='EpisodeRecorded' AND event_id NOT IN ('busy-1','busy-2');
        UPDATE fading SET event_id='forgot-'||event_id,event_type='EpisodeAccessibilityChanged',schema_version=1,
          actor_sequence=actor_sequence+(SELECT max(actor_sequence) FROM busy),
          payload=jsonb_build_object('episodeId',payload->>'episodeId','accessibility','inaccessible',
            'consolidationId','consolidation-recall','simulationTime',simulation_time,'provenance',payload->'provenance');
        INSERT INTO busy SELECT * FROM fading;`
            : `UPDATE busy SET payload=jsonb_set(payload,'{place,spaceId}','"beacon.orchard"')
          WHERE event_id='busy-1';`
        }
        UPDATE busy SET payload_hash='sha256:'||encode(sha256(convert_to(payload::text,'UTF8')),'hex');
        INSERT INTO clockgrove.cognitive_events SELECT * FROM busy ORDER BY actor_sequence;
        INSERT INTO clockgrove.cognitive_search
          (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
           revision,epistemic,content,byte_length,source_hash,principal_id)
          SELECT * FROM clockgrove.cognitive_search_journal WHERE event_id LIKE 'busy-%';
        ANALYZE clockgrove.cognitive_search;`;
}
