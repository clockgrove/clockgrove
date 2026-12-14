-- One membership in-force rule (issue 1209), as the superuser over seed.sql, on the paths a background
-- worker reaches without the runtime's authorizer: activation, delivery and its consent policy, actor
-- mute, usage admission (through the hook registrar's membership), usage budgets and authoring.
-- seed.sql's principal-later is first committed a minute ago and admitted on every path, then
-- committed an hour ahead and admitted on none. The failure names every path that still admits it.
BEGIN;
UPDATE clockgrove.world_memberships SET roles = ARRAY['owner'],
  grants = ARRAY['runtime:world-command', 'runtime:world-observe', 'runtime:world-inspect', 'runtime:actor-govern',
    'runtime:world-operate', 'runtime:world-author'],
  privacy_ceiling = '{"version":1,"allowedCategories":["conversation","private_cognition","operator_evidence"]}',
  committed_at = statement_timestamp() - interval '1 minute'
 WHERE membership_id = 'world-membership-later';
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'later-session', 'principal-later', 'persona-later');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode)
  VALUES ('tenant-a', 'later-session', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper', 'cognitive');
INSERT INTO clockgrove.artifact_data_keys (tenant_id, world_id, privacy_class, key_version, kek_id, wrapped_key)
  VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('c1', 61), 'hex'))
  ON CONFLICT DO NOTHING;
INSERT INTO clockgrove.artifact_references (tenant_id, world_id, timeline_id, partition_id, space_id,
  artifact_id, content_hash, media_type, inline_content, byte_length, privacy_class, retention_class,
  encryption, data_key_version)
  SELECT 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'later-input',
    'sha256:' || encode(sha256(bytes), 'hex'), 'text/plain;charset=utf-8', bytes, octet_length(bytes),
    'conversation', 'durable', 'aes-256-gcm-v1', 1
    FROM (VALUES (decode('01' || repeat('c7', 40), 'hex'))) AS sealed (bytes);
INSERT INTO clockgrove.conversation_turn_fibers (tenant_id, session_id, message_id, world_id,
  timeline_id, actor_id, principal_id, persona_id, input_artifact_id)
  VALUES ('tenant-a', 'later-session', 'later-message', 'world-a', 'timeline-a', 'keeper',
    'principal-later', 'persona-later', 'later-input');
INSERT INTO clockgrove.delivery_consent (tenant_id, world_id, timeline_id, space_id, actor_id,
  principal_id, enabled, timezone, version, budget_limit)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'keeper', 'principal-later', true, 'UTC', 1, 1);
INSERT INTO clockgrove.usage_admission_hooks (tenant_id, world_id, timeline_id, space_id,
  principal_id, hook_id, url)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-later', 'later-hook',
    'https://hooks.example/admit');

-- The paths that admit principal-later now.
CREATE FUNCTION pg_temp.later_admitted() RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE
  admitted text[] := '{}';
  admission record;
BEGIN
  PERFORM set_config('app.tenant_id', 'tenant-a', true), set_config('app.principal_id', 'principal-later', true),
    set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["conversation","private_cognition","operator_evidence"]}', true);
  IF clockgrove.runtime_activation_authorized('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-later') THEN
    admitted := array_append(admitted, 'runtime_activation_authorized');
  END IF;
  IF clockgrove.runtime_delivery_authorized('tenant-a', 'world-a', 'timeline-a', NULL, 'principal-later', 'keeper') THEN
    admitted := array_append(admitted, 'runtime_delivery_authorized');
  END IF;
  SET LOCAL ROLE clockgrove_runtime;
  IF EXISTS (SELECT FROM clockgrove.delivery_consent WHERE principal_id = 'principal-later') THEN
    admitted := array_append(admitted, 'delivery_consent policy');
  END IF;
  RESET ROLE;
  BEGIN
    PERFORM clockgrove.set_actor_mute('world-a', 'timeline-a', 'space-a', 'keeper', 'later-session', true);
    admitted := array_append(admitted, 'set_actor_mute');
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'actor mute refused' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM clockgrove.set_usage_budget('tenant-a', 'world-a', 'timeline-a', 'space-a', 'world',
      'model_call', 'calls', 'total', 1000000);
    admitted := array_append(admitted, 'set_usage_budget');
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'usage budget refused' THEN RAISE; END IF;
  END;
  IF clockgrove.authoring_author('tenant-a', 'world-a', 'timeline-a') THEN
    admitted := array_append(admitted, 'authoring_author');
  END IF;
  -- The turn is principal-later's either way; the hook's registrar membership decides admission.
  SELECT * INTO STRICT admission FROM clockgrove.admit_usage('tenant-a', 'later-session', 'later-message',
    'model_call', NULL, 'run_step');
  IF admission.decision = 'admitted' AND admission.hook_id = 'later-hook' THEN
    admitted := array_append(admitted, 'admit_usage');
  ELSIF admission.cause IS DISTINCT FROM 'usage_admission_unavailable' THEN
    RAISE EXCEPTION 'admit_usage refused for another cause: %', admission.cause;
  END IF;
  RETURN admitted;
END $$;

DO $$
DECLARE admitted text[] := pg_temp.later_admitted();
BEGIN
  IF cardinality(admitted) <> 7 THEN
    RAISE EXCEPTION 'a membership in force was refused; admitted only by: %', array_to_string(admitted, ', ');
  END IF;
END $$;
UPDATE clockgrove.world_memberships SET committed_at = statement_timestamp() + interval '1 hour'
 WHERE membership_id = 'world-membership-later';
DO $$
DECLARE admitted text[] := pg_temp.later_admitted();
BEGIN
  IF cardinality(admitted) <> 0 THEN
    RAISE EXCEPTION 'a membership committed in the future was admitted by: %', array_to_string(admitted, ', ');
  END IF;
END $$;
SELECT 'membership_in_force_ok';
ROLLBACK;
