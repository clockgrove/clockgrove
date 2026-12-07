-- A genuine hit skips the ranker, even when the cached result is empty. PostgreSQL's
-- transaction-local counters observe the configured SQL functions without replacing them.
BEGIN;
SET track_functions = 'all';
SET LOCAL ROLE clockgrove_runtime;
SELECT set_config('app.tenant_id', 'tenant-a', false),
       set_config('app.principal_id', 'principal-a', false),
       set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene","conversation"]}', false);
INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
  VALUES ('tenant-a','session-cache-ttl','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
  VALUES ('tenant-a','session-cache-ttl','world-a','timeline-a','partition-a','space-a','actor-cache-ttl','cognitive');
RESET ROLE;

DO $$
DECLARE
  phase text;
  scope_name text;
  expected_fills integer := 0;
  actor_ranker regprocedure := 'clockgrove.actor_memory_candidates(text,text,text)';
  source_ranker regprocedure := 'clockgrove.turn_source_candidates(text,text,text,text[])';
BEGIN
  FOREACH phase IN ARRAY ARRAY['cold','warm','expired','hidden session'] LOOP
    IF phase = 'expired' THEN
      -- statement_timestamp() is fixed throughout this DO statement. Reach the exact
      -- expiry boundary without sleeping or changing a canonical source.
      UPDATE clockgrove.retrieval_cache SET expires_at=statement_timestamp()
        WHERE tenant_id='tenant-a' AND actor_id='actor-cache-ttl';
    END IF;
    SET LOCAL ROLE clockgrove_runtime;
    IF phase = 'hidden session' THEN
      PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
      IF EXISTS (SELECT 1 FROM clockgrove.conversation_sessions WHERE session_id='session-cache-ttl') THEN
        RAISE EXCEPTION 'session fixture is visible under the public-only ceiling';
      END IF;
    END IF;
    FOREACH scope_name IN ARRAY ARRAY['actor','space','world'] LOOP
      IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-ttl',scope_name,'cachettlfixture')
           IS DISTINCT FROM '[]'::jsonb THEN
        RAISE EXCEPTION 'unexpected retrieval result for % scope in %',scope_name,phase;
      END IF;
    END LOOP;
    RESET ROLE;
    IF phase IN ('cold','expired') THEN
      expected_fills := expected_fills + 1;
    END IF;
    IF pg_stat_get_xact_function_calls(actor_ranker) IS DISTINCT FROM expected_fills::bigint OR
       pg_stat_get_xact_function_calls(source_ranker) IS DISTINCT FROM (2*expected_fills)::bigint THEN
      RAISE EXCEPTION 'unexpected number of actor or source ranker calls in %',phase;
    END IF;
    IF (SELECT count(*) FROM clockgrove.retrieval_cache WHERE tenant_id='tenant-a' AND actor_id='actor-cache-ttl'
         AND expires_at=statement_timestamp()+interval '10 minutes') <> 3 THEN
      RAISE EXCEPTION 'expected one ten-minute cache entry per scope in %',phase;
    END IF;
  END LOOP;
END;
$$;
COMMIT;

-- Each snapshot can read its own authorized candidates but cannot consume or populate the
-- shared cache. The read-committed transaction above left a warm entry for this exact query.
CREATE PROCEDURE pg_temp.expect_uncached_read() LANGUAGE plpgsql AS $$
DECLARE question text;
  ranker regprocedure := 'clockgrove.actor_memory_candidates(text,text,text)';
  before_calls bigint := coalesce(pg_stat_get_xact_function_calls(ranker),0);
  cache regclass := 'clockgrove.retrieval_cache';
  before_inserts bigint := pg_stat_get_xact_tuples_inserted(cache);
BEGIN
  SET LOCAL ROLE clockgrove_runtime;
  PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation"]}',true);
  FOREACH question IN ARRAY ARRAY['cachettlfixture','uncachedfixture'] LOOP
    IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-ttl','actor',question)
        IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'unexpected snapshot candidates'; END IF;
  END LOOP;
  RESET ROLE;
  IF pg_stat_get_xact_function_calls(ranker) IS DISTINCT FROM before_calls+2 OR
     pg_stat_get_xact_tuples_inserted(cache) IS DISTINCT FROM before_inserts THEN
    RAISE EXCEPTION 'snapshot lookup must rank both queries without filling the cache';
  END IF;
END;
$$;
BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY;
CALL pg_temp.expect_uncached_read();
ROLLBACK;
CREATE PROCEDURE pg_temp.expect_fixed_snapshot_write_refused() LANGUAGE plpgsql AS $$
BEGIN
  UPDATE clockgrove.world_memberships SET grants=grants WHERE tenant_id='tenant-a' AND principal_id='principal-a';
  RAISE EXCEPTION 'fixed-snapshot source write succeeded';
EXCEPTION WHEN SQLSTATE '25000' THEN NULL;
END;
$$;
BEGIN ISOLATION LEVEL REPEATABLE READ;
CALL pg_temp.expect_uncached_read();
CALL pg_temp.expect_fixed_snapshot_write_refused();
ROLLBACK;
BEGIN ISOLATION LEVEL SERIALIZABLE;
CALL pg_temp.expect_uncached_read();
CALL pg_temp.expect_fixed_snapshot_write_refused();
ROLLBACK;

-- A membership move invalidates both worlds, so concurrent cache fills in either must
-- wait through commit. Inspect the held transaction locks without a timing-dependent race.
BEGIN;
INSERT INTO clockgrove.worlds (tenant_id,world_id) VALUES ('tenant-a','world-cache-destination');
INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id)
  VALUES ('tenant-a','world-cache-destination','timeline-cache-destination');
UPDATE clockgrove.world_memberships SET world_id='world-cache-destination',timeline_id='timeline-cache-destination'
  WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a' AND principal_id='principal-a';
DO $$
BEGIN
  IF EXISTS (
    SELECT hashtextextended('tenant-a:'||world,740) FROM (VALUES ('world-a'),('world-cache-destination')) AS moved(world)
    EXCEPT SELECT (classid::bigint << 32) | objid::bigint FROM pg_locks
      WHERE pid=pg_backend_pid() AND locktype='advisory' AND objsubid=1 AND mode='ExclusiveLock' AND granted
  ) THEN RAISE EXCEPTION 'membership move did not hold both world cache locks'; END IF;
END;
$$;
ROLLBACK;

-- A nonempty actor lookup ranks the authorized memories once on a miss and reuses their
-- origins on a hit. A fixed snapshot ranks once against its own view instead.
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
 VALUES ('tenant-a','session-vector-cache','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
 (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
 VALUES ('tenant-a','session-vector-cache','world-a','timeline-a','partition-a','space-a','actor-a','cognitive');
COMMIT;

CREATE PROCEDURE pg_temp.expect_vector_rank_calls(expected integer) LANGUAGE plpgsql AS $$
DECLARE ranker regprocedure := 'clockgrove.actor_memory_candidates(text,text,text)';
 before_calls bigint := coalesce(pg_stat_get_xact_function_calls(ranker),0);
 candidates jsonb;
BEGIN
 SET LOCAL ROLE clockgrove_runtime;
 SELECT clockgrove.turn_vector_candidates('tenant-a','session-vector-cache','actor','relieves hunger',
   'memory.embedding','unindexed',('[1,'||repeat('0,',1534)||'0]')::public.vector) INTO candidates;
 RESET ROLE;
 IF jsonb_array_length(candidates)<>1
  OR candidates->0->>'source_id' IS DISTINCT FROM ('belief:'||repeat('a',64))
  OR candidates->0 ? 'semantic' OR candidates->0 ? 'origin_timeline_id' THEN
  RAISE EXCEPTION 'expected the seeded actor belief with lexical-only fallback';
 END IF;
 IF pg_stat_get_xact_function_calls(ranker) IS DISTINCT FROM before_calls+expected THEN
  RAISE EXCEPTION 'expected % lexical rank calls for the scored lookup, observed %',
   expected,pg_stat_get_xact_function_calls(ranker)-before_calls;
 END IF;
END;
$$;
BEGIN;
CALL pg_temp.expect_vector_rank_calls(1);
CALL pg_temp.expect_vector_rank_calls(0);
COMMIT;
BEGIN READ ONLY;
CALL pg_temp.expect_vector_rank_calls(1);
ROLLBACK;
