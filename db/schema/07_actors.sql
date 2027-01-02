-- Actor processes, documents, activations, mutes and agent runs.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE FUNCTION clockgrove.activation_event_subscribers(t text, w text, tl text, event_types text[]) RETURNS TABLE(actor_id text, space_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT p.actor_id, p.space_id FROM clockgrove.actor_activation_policies p
  WHERE clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
    AND p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.configurations) c
      WHERE c->>'enabled'='true' AND c->>'kind' IN ('subscription','threshold')
        AND c->>'eventType' = ANY(event_types))
  ORDER BY p.actor_id
$$;

CREATE FUNCTION clockgrove.activation_model_gate(t text, w text, tl text, a text, p text, sid text, mid text, epoch bigint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE r clockgrove.actor_activations%ROWTYPE;
DECLARE policy clockgrove.actor_activation_policies%ROWTYPE;
DECLARE config jsonb;
DECLARE decision text := 'pending';
DECLARE why text := 'admitted';
DECLARE reserve boolean;
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'conversation')
    OR t IS DISTINCT FROM current_setting('app.tenant_id',true)
    OR p IS DISTINCT FROM clockgrove.runtime_principal_id() THEN RAISE EXCEPTION 'activation principal mismatch'; END IF;
  SELECT * INTO r FROM clockgrove.actor_activations WHERE tenant_id=t AND world_id=w
    AND timeline_id=tl AND actor_id=a AND session_id=sid AND message_id=mid AND principal_id=p
    ORDER BY leader DESC, causal_root LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO policy FROM clockgrove.actor_activation_policies WHERE tenant_id=t AND world_id=w
    AND timeline_id=tl AND actor_id=a AND principal_id=p FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'activation policy not found'; END IF;
  IF r.status IN ('noop','completed') THEN RETURN r.status; END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.conversation_turn_fibers f WHERE f.tenant_id=t
    AND f.session_id=sid AND f.message_id=mid AND f.lease_epoch=epoch AND f.phase='model_running') THEN
    RAISE EXCEPTION 'activation lease moved';
  END IF;
  SELECT value INTO config FROM jsonb_array_elements(policy.configurations) WHERE value->>'id'=r.configuration_id;
  IF NOT clockgrove.runtime_activation_authorized(t,w,tl,policy.space_id,p)
     OR NOT policy.allow_model OR coalesce((config->>'enabled')::boolean,false)=false THEN
    decision := 'deferred'; why := 'policy_denied';
  ELSIF config->>'compiledRoutine'='noop' THEN decision := 'noop'; why := 'compiled_noop';
  END IF;
  reserve := NOT r.has_reservation OR (r.model_epoch > 0 AND r.model_epoch <> epoch);
  IF decision='pending' AND reserve AND policy.model_calls_reserved >= policy.model_budget THEN
    decision := 'deferred'; why := 'budget_exhausted';
  END IF;
  IF decision='pending' THEN
    IF reserve THEN UPDATE clockgrove.actor_activation_policies SET model_calls_reserved=model_calls_reserved+1
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=a; END IF;
    UPDATE clockgrove.actor_activations SET status='pending',outcome=why,has_reservation=true,model_epoch=epoch
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=a AND activation_id=r.activation_id;
  ELSE
    IF decision='noop' THEN
      UPDATE clockgrove.actor_activation_policies SET configurations=(
        SELECT jsonb_agg(CASE WHEN value->>'id'=r.configuration_id
          THEN value || '{"enabled":false,"nextWakeAt":null}'::jsonb ELSE value END)
        FROM jsonb_array_elements(policy.configurations)
      ) WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=a;
    END IF;
    UPDATE clockgrove.actor_activations SET status=decision,outcome=why
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=a AND activation_id=r.activation_id;
  END IF;
  RETURN decision;
END $$;

CREATE FUNCTION clockgrove.actor_capability_policy(t text, w text, tl text, a text) RETURNS TABLE(owned boolean, revoked_capabilities text[], actor_dead boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT p.principal_id = clockgrove.runtime_principal_id(), p.revoked_capabilities,
         p.principal_id = clockgrove.runtime_principal_id()
           AND clockgrove.runtime_activation_authorized(t,w,tl,p.space_id,p.principal_id)
           AND clockgrove.actor_death_recorded(t,w,tl,a)
    FROM clockgrove.actor_activation_policies p
   WHERE clockgrove.has_runtime_context(t)
     AND p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl AND p.actor_id=a
     AND EXISTS (SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=p.space_id
         AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m))
$$;

CREATE FUNCTION clockgrove.append_actor_process_segment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  process clockgrove.actor_processes%ROWTYPE;
BEGIN
  SELECT * INTO process FROM clockgrove.actor_processes
   WHERE tenant_id = NEW.tenant_id AND process_id = NEW.process_id FOR UPDATE;
  IF NOT FOUND OR process.state <> 'active' THEN
    RAISE EXCEPTION 'a segment belongs to an active process' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.lease_epoch <> process.lease_epoch OR NEW.lease_holder IS DISTINCT FROM process.lease_holder THEN
    RAISE EXCEPTION 'stale process lease' USING ERRCODE = 'CG022';
  END IF;
  IF NEW.segment <> process.segments + 1 OR NEW.from_checkpoint <> process.checkpoint
     OR NEW.to_checkpoint > process.target THEN
    RAISE EXCEPTION 'a segment continues its process' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.segment > process.segment_limit THEN
    RAISE EXCEPTION 'process segment budget spent' USING ERRCODE = 'CG025';
  END IF;
  IF NEW.to_checkpoint - NEW.from_checkpoint > process.step_limit THEN
    RAISE EXCEPTION 'segment exceeds its step budget' USING ERRCODE = 'CG025';
  END IF;
  UPDATE clockgrove.actor_processes
     SET checkpoint = NEW.to_checkpoint, segments = NEW.segment,
         state = CASE WHEN NEW.to_checkpoint = process.target THEN 'completed' ELSE 'active' END
   WHERE tenant_id = NEW.tenant_id AND process_id = NEW.process_id;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.consume_world_reaction(envelope jsonb, replayed boolean DEFAULT false) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  dispatch clockgrove.event_dispatches%ROWTYPE;
  anchor clockgrove.events%ROWTYPE;
  receipt clockgrove.command_receipts%ROWTYPE;
  batch_ids text[];
  public_ids text[];
  has_death boolean;
  batch_valid boolean;
  principal text;
BEGIN
  SELECT * INTO dispatch FROM clockgrove.event_dispatches AS candidate
   WHERE candidate.tenant_id = clockgrove.runtime_tenant_id()
     AND candidate.tenant_id = envelope->>'tenantId'
     AND candidate.dispatch_id = envelope->>'messageId'
     AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  principal := clockgrove.world_reaction_principal(dispatch.tenant_id, dispatch.dispatch_id);
  IF principal IS NULL OR principal IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR envelope->'schemaVersion' IS DISTINCT FROM '2'::jsonb
     OR envelope ?| ARRAY['effectId', 'causationId', 'availableAt']
     OR envelope->>'channel' IS DISTINCT FROM 'world-reactions'
     OR envelope->>'worldId' IS DISTINCT FROM dispatch.world_id
     OR envelope->>'timelineId' IS DISTINCT FROM dispatch.timeline_id
     OR envelope->>'sourceEventId' IS DISTINCT FROM dispatch.event_id
     OR envelope->'payload' IS DISTINCT FROM dispatch.payload THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO anchor FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.event_id = dispatch.event_id;
  IF NOT FOUND OR envelope->>'correlationId' IS DISTINCT FROM anchor.correlation_id THEN
    RETURN 'invalid';
  END IF;
  SELECT * INTO receipt FROM clockgrove.command_receipts AS command
   WHERE command.tenant_id = dispatch.tenant_id AND command.command_id = anchor.command_id;
  IF NOT FOUND OR receipt.status <> 'committed' OR receipt.committed_at IS NULL THEN
    RETURN 'invalid';
  END IF;
  -- The definer verifies every receipt ID, but only the public events are dispatched. What visitors
  -- sensed or hold unseen may stand between them, as when one command holds the acts of several players.
  SELECT array_agg(event.event_id ORDER BY event.partition_sequence),
         array_agg(event.event_id ORDER BY event.partition_sequence)
           FILTER (WHERE event.privacy_class = 'public_scene'),
         bool_or(event.event_type = 'lifecycle.died'),
         bool_and(event.world_id = dispatch.world_id AND event.timeline_id = dispatch.timeline_id
           AND event.partition_id = dispatch.partition_id AND event.space_id = dispatch.space_id
           AND event.correlation_id = anchor.correlation_id
           AND ((event.privacy_class = 'public_scene'
                 AND clockgrove.runtime_can_access(event.tenant_id, event.privacy_class))
                OR (event.privacy_class = 'operator_evidence'
                    AND event.event_type IN ('visitor.decision', 'visitor.hearing', 'visitor.holding', 'visitor.sense'))))
    INTO batch_ids, public_ids, has_death, batch_valid
    FROM clockgrove.events AS event
   WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id;
  IF batch_valid IS DISTINCT FROM true
     OR batch_ids IS DISTINCT FROM receipt.canonical_event_ids
     OR public_ids[1] IS DISTINCT FROM dispatch.event_id
     OR dispatch.dispatch_id IS DISTINCT FROM anchor.command_id || ':dispatch:world-reactions'
     OR dispatch.payload IS DISTINCT FROM jsonb_build_object(
       'eventId', dispatch.event_id, 'eventCount', cardinality(public_ids)) THEN
    RETURN 'invalid';
  END IF;
  -- The row lock serializes concurrent duplicates. A retry after COMMIT observes this same result;
  -- no transport attempt count, event append or additional audit row participates in correctness.
  IF dispatch.consumed_at IS NOT NULL THEN RETURN 'duplicate'; END IF;
  -- Release the dispatch lock during replay. A crash leaves consumption pending.
  IF NOT replayed AND has_death THEN RETURN 'catch_up'; END IF;
  -- Session locks and consumption share the dispatch fence: neither survives alone.
  UPDATE clockgrove.conversation_sessions AS session SET state = 'locked'
   WHERE session.tenant_id = dispatch.tenant_id
     AND session.world_id = dispatch.world_id
     AND session.timeline_id = dispatch.timeline_id
     AND session.state NOT IN ('deleted', 'locked')
     AND session.actor_id IN (
       SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
        WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
          AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activation_policies AS policy
     SET configurations = (
       SELECT coalesce(jsonb_agg(configuration || '{"enabled":false,"nextWakeAt":null,"deathDisposition":"actor_dead"}'::jsonb ORDER BY position), '[]'::jsonb)
         FROM jsonb_array_elements(policy.configurations) WITH ORDINALITY AS entries(configuration, position))
   WHERE policy.tenant_id = dispatch.tenant_id AND policy.world_id = dispatch.world_id
     AND policy.timeline_id = dispatch.timeline_id
     AND policy.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.actor_activations AS activation SET status = 'completed', outcome = 'actor_dead'
   WHERE activation.tenant_id = dispatch.tenant_id AND activation.world_id = dispatch.world_id
     AND activation.timeline_id = dispatch.timeline_id AND activation.status IN ('pending','deferred')
     AND activation.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.consolidation_jobs AS job
     SET state='failed', reason='actor_dead', updated_at=statement_timestamp(),
         failed_step=CASE job.state WHEN 'requested' THEN 'manifest' WHEN 'manifested' THEN 'decide' ELSE 'commit' END
   WHERE job.tenant_id = dispatch.tenant_id AND job.world_id = dispatch.world_id
     AND job.timeline_id = dispatch.timeline_id AND job.state IN ('requested','manifested','decided')
     AND job.actor_id IN (SELECT event.payload->>'lifecycleActorId' FROM clockgrove.events AS event
       WHERE event.tenant_id = dispatch.tenant_id AND event.command_id = anchor.command_id
         AND event.event_type = 'lifecycle.died');
  UPDATE clockgrove.event_dispatches SET consumed_at = statement_timestamp(),
    consumed_principal_id = principal
   WHERE tenant_id = dispatch.tenant_id AND dispatch_id = dispatch.dispatch_id;
  RETURN 'consumed';
END;
$$;

CREATE FUNCTION clockgrove.due_world_reaction_principals(p_tenant text, p_limit integer) RETURNS TABLE(tenant_id text, principal_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH due AS (
    SELECT dispatch.tenant_id, dispatch.world_id
      FROM clockgrove.event_dispatches AS dispatch
     JOIN clockgrove.timelines tl USING (tenant_id, world_id, timeline_id)
     WHERE tl.retired_at IS NULL AND (p_tenant IS NULL OR dispatch.tenant_id = p_tenant)
       AND dispatch.channel = 'world-reactions' AND dispatch.privacy_class = 'public_scene'
       AND (dispatch.status IN ('pending', 'leased') OR
            (dispatch.status = 'delivered' AND dispatch.consumed_at IS NULL AND dispatch.dead_lettered_at IS NULL
             AND clockgrove.is_crossing_batch(dispatch.tenant_id, dispatch.event_id)))
       AND dispatch.next_attempt_at <= statement_timestamp()
     ORDER BY dispatch.next_attempt_at, dispatch.tenant_id, dispatch.dispatch_id
     LIMIT greatest(p_limit, 0)
  )
  SELECT DISTINCT due.tenant_id, principal.principal_id
    FROM due JOIN clockgrove.tenant_principals AS principal
      ON principal.tenant_id = due.tenant_id AND principal.system_world_id = due.world_id
   ORDER BY due.tenant_id, principal.principal_id
$$;

CREATE FUNCTION clockgrove.guard_activation_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NEW.session_id IS DISTINCT FROM OLD.session_id THEN
    IF OLD.status <> 'deferred'
       OR EXISTS (SELECT 1 FROM clockgrove.conversation_turn_fibers AS fiber
                   WHERE fiber.tenant_id = OLD.tenant_id AND fiber.session_id = OLD.session_id
                     AND fiber.message_id = OLD.message_id)
       OR NOT EXISTS (
         SELECT 1 FROM clockgrove.conversation_sessions AS wake
           JOIN clockgrove.conversation_participants AS participant
             ON participant.tenant_id = wake.tenant_id AND participant.session_id = wake.session_id
          WHERE wake.tenant_id = NEW.tenant_id AND wake.session_id = NEW.session_id
            AND wake.wake_of IS NOT NULL AND wake.world_id = NEW.world_id
            AND wake.timeline_id = NEW.timeline_id AND wake.space_id = NEW.space_id
            AND wake.actor_id = NEW.actor_id AND participant.principal_id = NEW.principal_id)
    THEN
      RAISE EXCEPTION 'activation session is fixed';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_activation_status() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT ((OLD.status IN ('pending','deferred') AND NEW.status IN ('pending','deferred','noop','completed'))
    OR (OLD.status='noop' AND NEW.status='noop')) THEN
    RAISE EXCEPTION 'activation decision is terminal';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_actor_activation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM clockgrove.conversation_sessions s
    JOIN clockgrove.conversation_participants cp
      ON cp.tenant_id=s.tenant_id AND cp.session_id=s.session_id
    WHERE s.tenant_id=NEW.tenant_id AND s.world_id=NEW.world_id
      AND s.timeline_id=NEW.timeline_id AND s.space_id=NEW.space_id
      AND s.actor_id=NEW.actor_id AND s.session_id=NEW.session_id
      AND cp.principal_id=NEW.principal_id
  ) THEN RAISE EXCEPTION 'activation conversation not found'; END IF;
  UPDATE clockgrove.actor_activation_policies p
    SET receipt_count = p.receipt_count + 1,
      period_index = greatest(p.period_index, n.current),
      period_wakes = CASE WHEN p.period_index < n.current THEN 0 ELSE p.period_wakes END + 1,
      model_calls_reserved = CASE WHEN p.period_index < n.current THEN 0 ELSE p.model_calls_reserved END
    FROM (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000 / q.budget_period_ms)::bigint AS current
      FROM clockgrove.actor_activation_policies q
      WHERE q.tenant_id = NEW.tenant_id AND q.world_id = NEW.world_id AND q.timeline_id = NEW.timeline_id
        AND q.actor_id = NEW.actor_id) n
    WHERE p.tenant_id = NEW.tenant_id AND p.world_id = NEW.world_id AND p.timeline_id = NEW.timeline_id
      AND p.actor_id = NEW.actor_id AND p.principal_id = NEW.principal_id AND p.space_id=NEW.space_id
      AND (p.period_index < n.current OR p.period_wakes < p.wake_limit);
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM clockgrove.actor_activation_policies
      WHERE tenant_id = NEW.tenant_id AND world_id = NEW.world_id AND timeline_id = NEW.timeline_id
        AND actor_id = NEW.actor_id AND principal_id = NEW.principal_id AND space_id=NEW.space_id)
    THEN RAISE EXCEPTION 'activation wake limit reached' USING ERRCODE = 'check_violation'; END IF;
    RAISE EXCEPTION 'activation policy not found';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_actor_document() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.current_version := 0;
    NEW.state := 'active';
    PERFORM pg_advisory_xact_lock(hashtext(
      'actor-documents:' || NEW.tenant_id || ':' || NEW.world_id || ':' || NEW.timeline_id || ':'
      || coalesce(NEW.actor_id, NEW.audience_kind || ':' || NEW.audience_id)));
    IF (SELECT count(*) FROM clockgrove.actor_documents
         WHERE tenant_id = NEW.tenant_id AND world_id = NEW.world_id
           AND timeline_id = NEW.timeline_id AND actor_id IS NOT DISTINCT FROM NEW.actor_id
           AND audience_kind IS NOT DISTINCT FROM NEW.audience_kind AND audience_id IS NOT DISTINCT FROM NEW.audience_id) >= 256 THEN
      RAISE EXCEPTION 'actor document limit reached' USING ERRCODE = 'CG022';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_actor_document_version() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  document clockgrove.actor_documents%ROWTYPE;
  change clockgrove.document_change_sets%ROWTYPE;
  frozen jsonb;
  sentence jsonb;
  citation jsonb;
  disclosure jsonb;
  generated boolean;
  recorded jsonb;
  cited_ids text[] := ARRAY[]::text[];
  rendered text := '';
  line text;

BEGIN
  SELECT * INTO document FROM clockgrove.actor_documents
   WHERE tenant_id = NEW.tenant_id AND document_id = NEW.document_id FOR UPDATE;
  SELECT * INTO change FROM clockgrove.document_change_sets
   WHERE tenant_id = NEW.tenant_id AND change_set_id = NEW.change_set_id;
  IF NOT FOUND OR change.status <> 'committed' OR change.actor_id IS DISTINCT FROM document.actor_id
     OR change.world_id <> document.world_id OR change.timeline_id <> document.timeline_id
     OR NEW.actor_id IS DISTINCT FROM document.actor_id OR NEW.world_id <> document.world_id
     OR NEW.timeline_id <> document.timeline_id
     OR NEW.session_id IS DISTINCT FROM document.session_id
     OR (NEW.audience_kind,NEW.audience_id,NEW.scope_space_id) IS DISTINCT FROM (document.audience_kind,document.audience_id,document.scope_space_id)
     OR (change.audience_kind,change.audience_id,change.scope_space_id) IS DISTINCT FROM (document.audience_kind,document.audience_id,document.scope_space_id) THEN
    RAISE EXCEPTION 'a version belongs to a committed change set of its actor' USING ERRCODE = 'CG023';
  END IF;
  -- Summary adoption is a world-system action, even for operators on the private read ceiling.
  NEW.summary_withheld := false;
  IF document.kind IN ('summary','field-guide') THEN
    IF change.principal_id <> 'system:world:' || document.world_id
       OR clockgrove.runtime_principal_id() <> change.principal_id
       OR NOT clockgrove.has_runtime_context(NEW.tenant_id)
       OR change.proposer <> 'operator' OR NEW.byte_length > (CASE WHEN document.kind='field-guide' THEN 8192 ELSE 4096 END)
       OR NEW.summary_evidence IS NULL THEN
      RAISE EXCEPTION 'summary adoption requires its world system writer and bounded evidence' USING ERRCODE = 'CG023';
    END IF;
    IF jsonb_typeof(NEW.summary_evidence) <> 'object'
       OR NOT (NEW.summary_evidence ?& ARRAY['consolidationId','sentences'])
       OR NEW.summary_evidence - (CASE WHEN document.kind='field-guide' THEN ARRAY['consolidationId','sentences','guide'] ELSE ARRAY['consolidationId','sentences'] END) <> '{}'::jsonb
       OR jsonb_typeof(NEW.summary_evidence->'sentences') <> 'array'
       OR jsonb_array_length(NEW.summary_evidence->'sentences') = 0 THEN
      RAISE EXCEPTION 'summary evidence is malformed' USING ERRCODE = 'CG023';
    END IF;
    SELECT manifest, summary, NEW.change_set_id = 'summary:' || consolidation_id
      INTO frozen, recorded, generated FROM clockgrove.consolidation_jobs
     WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND timeline_id=NEW.timeline_id
       AND actor_id IS NOT DISTINCT FROM NEW.actor_id
       AND audience_kind IS NOT DISTINCT FROM NEW.audience_kind AND audience_id IS NOT DISTINCT FROM NEW.audience_id
       AND (NEW.audience_kind IS DISTINCT FROM 'space' OR space_id=NEW.scope_space_id) AND consolidation_id=NEW.summary_evidence->>'consolidationId'
       AND state IN ('manifested','decided','committed');
    IF frozen IS NULL THEN
      RAISE EXCEPTION 'summary needs a frozen actor manifest' USING ERRCODE = 'CG023';
    END IF;
    IF generated AND EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs job
      WHERE job.tenant_id=NEW.tenant_id AND job.consolidation_id=NEW.summary_evidence->>'consolidationId'
        AND job.rebuild_document_id IS NOT NULL
        AND (job.rebuild_document_id<>NEW.document_id OR job.rebuild_version<>document.current_version)) THEN
      RAISE EXCEPTION 'rebuild target head has changed' USING ERRCODE='CG024';
    END IF;
    IF generated AND ((document.path <> (CASE WHEN document.kind='field-guide' THEN 'field-guides/consolidation.md' ELSE 'summaries/consolidation.md' END) AND NOT EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs job WHERE job.tenant_id=NEW.tenant_id AND job.consolidation_id=NEW.summary_evidence->>'consolidationId' AND job.rebuild_document_id=NEW.document_id AND job.rebuild_version=document.current_version)) OR recorded IS NULL
       OR recorded IS DISTINCT FROM NEW.summary_evidence - 'consolidationId') THEN
      RAISE EXCEPTION 'generated summary must adopt its recorded proposal' USING ERRCODE = 'CG023';
    END IF;
    IF document.actor_id IS NULL AND clockgrove.valid_shared_consolidation_manifest(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.scope_space_id,NEW.audience_kind,NEW.audience_id,frozen) IS NOT TRUE THEN
      RAISE EXCEPTION 'shared summary has unauthorized model inputs' USING ERRCODE='CG023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(frozen->'items','[]') || coalesce(frozen->'publicSources','[]')) item
      WHERE NOT clockgrove.consolidation_source_available(NEW.tenant_id,NEW.world_id,NEW.timeline_id,item->>'eventId',item->>'payloadHash')) THEN
      RAISE EXCEPTION 'summary source has been deleted or changed' USING ERRCODE='CG023';
    END IF;
    -- Installed pack resources are immutable. Decide the participant audience from canonical
    -- sources while validating this version, before any session can see its text or citations.
    SELECT actor INTO disclosure
      FROM clockgrove_birth.pack_installations installation
      JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
      CROSS JOIN LATERAL (SELECT convert_from(resource.content,'UTF8')::jsonb AS data) policy
      CROSS JOIN LATERAL jsonb_array_elements(policy.data->'actors') actor
     WHERE installation.tenant_id=NEW.tenant_id AND installation.world_id=NEW.world_id
       AND resource.resource_kind='policies' AND policy.data->>'type'='clockgrove.disclosure-policy'
       AND actor->>'actorId'=NEW.actor_id;
    NEW.summary_withheld := coalesce(disclosure ? 'retrievalScopes'
      AND NOT ((disclosure->'retrievalScopes') ? 'actor'), false);
    IF document.kind='field-guide' THEN
      IF document.actor_id IS NULL OR NEW.version>100
         OR NEW.summary_evidence->'guide'->'audience' IS DISTINCT FROM jsonb_build_object('kind','actor','actorId',document.actor_id)
         OR jsonb_typeof(NEW.summary_evidence->'guide') IS DISTINCT FROM 'object'
         OR NOT (NEW.summary_evidence->'guide' ?& ARRAY['title','audience','changes']) THEN
        RAISE EXCEPTION 'guide requires its private author audience and bounded versions' USING ERRCODE='CG023';
      END IF;
      FOR line IN SELECT value FROM unnest(ARRAY[NEW.summary_evidence->'guide'->>'title',NEW.summary_evidence->'guide'->'changes'->>'what',NEW.summary_evidence->'guide'->'changes'->>'why']) value LOOP
        IF line IS NULL OR line='' OR line<>btrim(line) OR line ~ U&'[\000A\000D\0085\2028\2029]' THEN
          RAISE EXCEPTION 'guide metadata is malformed' USING ERRCODE='CG023';
        END IF;
      END LOOP;
      rendered := '# '||(NEW.summary_evidence->'guide'->>'title')||E'\nAuthor: '||document.actor_id||E'\nAudience: actor:'||document.actor_id||E'\nChanged: '||(NEW.summary_evidence->'guide'->'changes'->>'what')||E'\nWhy: '||(NEW.summary_evidence->'guide'->'changes'->>'why');
    END IF;
    FOR sentence IN SELECT value FROM jsonb_array_elements(NEW.summary_evidence->'sentences') LOOP
      IF jsonb_typeof(sentence) <> 'object' OR NOT (sentence ?& ARRAY['text','cites'])
         OR sentence - (CASE WHEN document.kind='field-guide' THEN ARRAY['text','cites','confidence','limits'] ELSE ARRAY['text','cites'] END) <> '{}'::jsonb
         OR jsonb_typeof(sentence->'text') <> 'string'
         OR sentence->>'text' <> btrim(sentence->>'text')
         -- The application's String.trim: no leading or trailing whitespace of any kind.
         OR sentence->>'text' ~ '^[[:space:]\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]|[[:space:]\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]$'
         OR sentence->>'text' !~ '^[^\r\n\[\]]+$'
         OR sentence->>'text' ~ U&'[\0085\2028\2029]'
         OR jsonb_typeof(sentence->'cites') <> 'array'
         OR jsonb_array_length(sentence->'cites') = 0 THEN
        RAISE EXCEPTION 'summary has an uncited or malformed sentence' USING ERRCODE = 'CG023';
      END IF;
      IF (SELECT count(*) <> count(DISTINCT value) FROM jsonb_array_elements(sentence->'cites')) THEN
        RAISE EXCEPTION 'summary repeats a citation' USING ERRCODE = 'CG023';
      END IF;
      line := sentence->>'text';
      FOR citation IN SELECT value FROM jsonb_array_elements(sentence->'cites') LOOP
        PERFORM 1
          FROM jsonb_array_elements(frozen->'items') item
          JOIN clockgrove.cognitive_events source
            ON source.tenant_id=NEW.tenant_id AND source.world_id=NEW.world_id
           AND source.timeline_id=NEW.timeline_id AND source.actor_id=NEW.actor_id
           AND source.event_id=item->>'eventId' AND source.payload_hash=item->>'payloadHash'
         WHERE item->>'eventId'=citation #>> '{}';
        IF NOT FOUND AND document.actor_id IS NULL THEN
          PERFORM 1 FROM jsonb_array_elements(frozen->'publicSources') item
            WHERE item->>'eventId'=citation #>> '{}'
              AND clockgrove.shared_consolidation_source(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.scope_space_id,NEW.audience_kind,NEW.audience_id,item->>'eventId',item->>'payloadHash');
        END IF;
        IF NOT FOUND OR jsonb_typeof(citation) <> 'string' OR citation #>> '{}' !~ '^[^[:space:]\[\]]+$' THEN
          RAISE EXCEPTION 'summary citation is not unchanged actor manifest evidence' USING ERRCODE = 'CG023';
        END IF;
        cited_ids := array_append(cited_ids, citation #>> '{}');
        line := line || ' [event:' || (citation #>> '{}') || ']';
      END LOOP;
      IF document.kind='field-guide' THEN
        IF jsonb_typeof(sentence->'confidence') IS DISTINCT FROM 'number' OR sentence->>'confidence' !~ '^[0-9]+$' OR (sentence->>'confidence')::numeric>10000
           OR jsonb_typeof(sentence->'limits') IS DISTINCT FROM 'string' OR sentence->>'limits'='' OR sentence->>'limits'<>btrim(sentence->>'limits') OR sentence->>'limits' ~ U&'[\000A\000D\0085\2028\2029]' THEN
          RAISE EXCEPTION 'guide advice needs confidence and contextual limits' USING ERRCODE='CG023';
        END IF;
        line := line || ' Confidence: '||(sentence->>'confidence')||'/10000; limits: '||(sentence->>'limits');
      END IF;
      rendered := rendered || CASE WHEN rendered='' THEN '' ELSE E'\n' END || line;
    END LOOP;
    -- The generation route sent every manifest item to the model. Its output cannot opt
    -- back into the participant audience by omitting an input from its citations. A direct
    -- system-authored change set supplies its explicit citations, even for the same job.
    NEW.summary_withheld := NEW.summary_withheld OR EXISTS (
      SELECT 1
        FROM jsonb_array_elements(frozen->'items') item
        LEFT JOIN clockgrove.cognitive_events source
          ON source.tenant_id=NEW.tenant_id AND source.world_id=NEW.world_id
         AND source.timeline_id=NEW.timeline_id AND source.actor_id=NEW.actor_id
         AND source.event_id=item->>'eventId' AND source.payload_hash=item->>'payloadHash'
        CROSS JOIN LATERAL (
          SELECT CASE source.event_type WHEN 'BeliefRevised' THEN 'belief'
                                        WHEN 'EpisodeRecorded' THEN 'episode' END AS kind,
                 clockgrove.cognitive_search_text(source.event_type,source.payload) AS content
        ) input
       WHERE (generated OR item->>'eventId'=ANY(cited_ids))
         AND (input.kind IS NULL OR input.content IS NULL
           OR (input.kind='episode' AND source.payload->'provenance'->>'epistemic' IS DISTINCT FROM 'direct')
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(disclosure->'withhold') rule
              WHERE (NOT (rule ? 'kinds') OR (rule->'kinds') ? input.kind)
                AND (NOT (rule ? 'about') OR (rule->'about') ?| regexp_split_to_array(input.content,'[[:space:]]+'))
           ))
    );
    IF NEW.content <> rendered THEN
      RAISE EXCEPTION 'summary content must match its cited sentences exactly' USING ERRCODE = 'CG023';
    END IF;
  ELSIF NEW.summary_evidence IS NOT NULL THEN
    RAISE EXCEPTION 'summary evidence belongs only to summary documents' USING ERRCODE = 'CG023';
  END IF;
  -- A model writes its actor-writable documents, and an active version of a skill (issue 500) only
  -- from a running run of that actor and session whose context manifest is recorded: the turn the
  -- application validated the skill against, in this transaction.
  IF change.proposer = 'model' AND (
       (document.write_class <> 'actor_writable' AND NOT (
          document.kind = 'skill' AND NEW.state = 'active' AND EXISTS (
            SELECT 1 FROM clockgrove.agent_runs AS run
              JOIN clockgrove.context_manifests AS manifest
                ON manifest.tenant_id = run.tenant_id AND manifest.run_id = run.run_id
             WHERE run.tenant_id = change.tenant_id AND run.run_id = change.run_id
               AND run.status = 'running' AND run.actor_id = document.actor_id
               AND run.session_id = change.session_id AND run.world_id = document.world_id
               AND run.timeline_id = document.timeline_id)))
     OR (document.session_id IS NOT NULL AND document.session_id <> change.session_id)) THEN
    RAISE EXCEPTION 'a model proposal writes only its actor-writable documents and validated skills'
      USING ERRCODE = 'CG023';
  END IF;
  IF change.proposer = 'operator' AND NOT clockgrove.privacy_allows('private_cognition') THEN
    RAISE EXCEPTION 'an operator change set needs private_cognition' USING ERRCODE = 'CG023';
  END IF;
  IF NEW.version <> document.current_version + 1 THEN
    RAISE EXCEPTION 'a version follows its document''s head' USING ERRCODE = 'CG024';
  END IF;
  IF document.state = 'archived' THEN
    RAISE EXCEPTION 'an archived document never changes' USING ERRCODE = 'CG024';
  END IF;
  UPDATE clockgrove.actor_documents
     SET current_version = NEW.version, state = NEW.state, updated_at = statement_timestamp()
   WHERE tenant_id = NEW.tenant_id AND document_id = NEW.document_id;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_actor_process() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.checkpoint <> 0 OR NEW.segments <> 0 OR NEW.lease_epoch <> 0 OR NEW.state <> 'active' THEN
      RAISE EXCEPTION 'a process starts at its beginning' USING ERRCODE = 'CG020';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.lease_epoch < OLD.lease_epoch OR NEW.checkpoint < OLD.checkpoint
     OR NEW.segments < OLD.segments THEN
    RAISE EXCEPTION 'a process only moves forward' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.mode <> OLD.mode OR NEW.segment_limit <> OLD.segment_limit
     OR NEW.step_limit <> OLD.step_limit THEN
    RAISE EXCEPTION 'a process keeps its mode and budget' USING ERRCODE = 'CG020';
  END IF;
  IF OLD.state = 'completed' AND NEW.lease_epoch <> OLD.lease_epoch THEN
    RAISE EXCEPTION 'a completed process takes no lease' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.lease_epoch <> OLD.lease_epoch AND OLD.segments >= OLD.segment_limit THEN
    RAISE EXCEPTION 'process segment budget spent' USING ERRCODE = 'CG025';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_agent_run() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  parent clockgrove.agent_runs%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'running' OR NEW.turn IS NOT NULL OR NEW.outcome_code IS NOT NULL THEN
      RAISE EXCEPTION 'a run starts running' USING ERRCODE = 'CG020';
    END IF;
    NEW.ended_at := NULL;
    IF NEW.parent_run_id IS NULL THEN
      IF NEW.root_run_id <> NEW.run_id THEN
        RAISE EXCEPTION 'a run without a parent is its own root' USING ERRCODE = 'CG020';
      END IF;
    ELSE
      SELECT * INTO parent FROM clockgrove.agent_runs
       WHERE tenant_id = NEW.tenant_id AND run_id = NEW.parent_run_id;
      IF NOT FOUND OR parent.root_run_id <> NEW.root_run_id
         OR parent.session_id <> NEW.session_id THEN
        RAISE EXCEPTION 'a child run shares its parent''s session and root' USING ERRCODE = 'CG020';
      END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('agent-runs:' || NEW.tenant_id || ':' || NEW.session_id));
    IF (SELECT count(*) FROM clockgrove.agent_runs
         WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id) >= 2000 THEN
      RAISE EXCEPTION 'session run limit reached' USING ERRCODE = 'CG021';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'a finished run never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.status = 'running' THEN
    RAISE EXCEPTION 'a run update records its disposition' USING ERRCODE = 'CG020';
  END IF;
  NEW.ended_at := clock_timestamp();
  IF NEW.status = 'completed' THEN
    IF EXISTS (SELECT 1 FROM clockgrove.run_steps
                WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND status = 'running') THEN
      RAISE EXCEPTION 'a run completes only when its steps have ended' USING ERRCODE = 'CG020';
    END IF;
  ELSE
    UPDATE clockgrove.run_steps
       SET status = NEW.status, outcome_code = coalesce(outcome_code, NEW.outcome_code)
     WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND status = 'running';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_catch_up_link() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  -- A canonical policy replacement retires only its old operational linkage, atomically with the
  -- already authorized clock-control command. Earned backlog and admission accounting stay intact.
  IF TG_OP = 'UPDATE' AND NEW.clock_policy IS DISTINCT FROM OLD.clock_policy
     AND ROW(NEW.catch_up_run_id, NEW.catch_up_owner_generation, NEW.catch_up_policy_version,
       NEW.catch_up_wall_time, NEW.catch_up_step, NEW.catch_up_reconcile_attempted_at)
       IS NOT DISTINCT FROM ROW(OLD.catch_up_run_id, OLD.catch_up_owner_generation,
       OLD.catch_up_policy_version, OLD.catch_up_wall_time, OLD.catch_up_step,
       OLD.catch_up_reconcile_attempted_at) THEN
    NEW.catch_up_run_id := NULL;
    NEW.catch_up_owner_generation := NULL;
    NEW.catch_up_policy_version := NULL;
    NEW.catch_up_wall_time := NULL;
    NEW.catch_up_step := NULL;
    NEW.catch_up_reconcile_attempted_at := NULL;
    RETURN NEW;
  END IF;
  IF (TG_OP = 'INSERT' AND NEW.catch_up_run_id IS NOT NULL) OR
     (TG_OP = 'UPDATE' AND ROW(NEW.catch_up_run_id, NEW.catch_up_owner_generation,
       NEW.catch_up_policy_version, NEW.catch_up_wall_time, NEW.catch_up_step)
       IS DISTINCT FROM ROW(OLD.catch_up_run_id, OLD.catch_up_owner_generation,
       OLD.catch_up_policy_version, OLD.catch_up_wall_time, OLD.catch_up_step)) THEN
    IF clockgrove.runtime_tenant_id() IS DISTINCT FROM NEW.tenant_id
       OR clockgrove.runtime_principal_id() IS DISTINCT FROM
          clockgrove.resolve_ready_clock_principal(NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.space_id)
       OR clockgrove.runtime_principal_id() IS NULL THEN
      RAISE EXCEPTION 'catch-up requires world system principal' USING ERRCODE = '42501';
    END IF;
    IF NEW.catch_up_run_id IS NOT NULL AND
       NEW.catch_up_owner_generation IS DISTINCT FROM NEW.clock_owner_generation THEN
      RAISE EXCEPTION 'catch-up owner is superseded' USING ERRCODE = 'CG006';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_run_step() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  run clockgrove.agent_runs%ROWTYPE;
BEGIN
  SELECT * INTO run FROM clockgrove.agent_runs
   WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id FOR UPDATE;
  IF NOT FOUND OR run.status <> 'running' OR run.session_id <> NEW.session_id THEN
    RAISE EXCEPTION 'a step belongs to a running run' USING ERRCODE = 'CG020';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.step <> 1 + (SELECT count(*) FROM clockgrove.run_steps
                         WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id) THEN
      RAISE EXCEPTION 'steps are numbered in order' USING ERRCODE = 'CG020';
    END IF;
  ELSIF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'a finished step never changes' USING ERRCODE = 'CG020';
  END IF;
  NEW.ended_at := CASE WHEN NEW.status = 'running' THEN NULL ELSE clock_timestamp() END;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.open_catch_up_operations(p_limit integer) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, space_id text, catch_up_run_id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE clockgrove.partition_states AS state SET catch_up_reconcile_attempted_at = statement_timestamp()
  WHERE (state.tenant_id, state.timeline_id, state.partition_id) IN (
    SELECT candidate.tenant_id, candidate.timeline_id, candidate.partition_id
    FROM clockgrove.partition_states AS candidate WHERE candidate.catch_up_run_id IS NOT NULL
    ORDER BY candidate.catch_up_reconcile_attempted_at NULLS FIRST,
      candidate.tenant_id, candidate.timeline_id, candidate.partition_id
    LIMIT greatest(p_limit, 0) FOR UPDATE SKIP LOCKED)
  RETURNING state.tenant_id, state.world_id, state.timeline_id, state.space_id, state.catch_up_run_id;
$$;

CREATE FUNCTION clockgrove.read_catch_up_operation(p_tenant text, p_world text, p_timeline text, p_space text, p_run text) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, space_id text, catch_up_run_id text, catch_up_owner_generation text, catch_up_policy_version text, catch_up_wall_time text, catch_up_step text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT state.tenant_id, state.world_id, state.timeline_id, state.space_id, state.catch_up_run_id,
    state.catch_up_owner_generation::text, state.catch_up_policy_version::text,
    state.catch_up_wall_time::text, state.catch_up_step::text
  FROM clockgrove.partition_states AS state
  WHERE state.tenant_id = p_tenant AND state.world_id = p_world AND state.timeline_id = p_timeline
    AND state.space_id = p_space AND state.catch_up_run_id = p_run
    AND (clockgrove.runtime_tenant_id() IS NULL OR clockgrove.runtime_tenant_id() = p_tenant);
$$;

CREATE FUNCTION clockgrove.rebase_activation_order() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rebase_activation_order needs a read committed transaction'
      USING ERRCODE = '25000';
  END IF;
  LOCK TABLE clockgrove.journal_events, clockgrove.actor_activation_policies,
    clockgrove.member_feed_cursors IN EXCLUSIVE MODE;
  -- Administrative repair changes the coordinate system, not the member's read progress.
  -- The table lock excludes runtime writers while its monotonic guard is suspended.
  ALTER TABLE clockgrove.member_feed_cursors DISABLE TRIGGER guard_feed_cursor;
  WITH cursors AS (
    SELECT DISTINCT tenant_id, world_id, timeline_id,
      event_cursor_transaction AS transaction_id, event_cursor AS position
    FROM clockgrove.actor_activation_policies
    UNION
    SELECT tenant_id, world_id, timeline_id, transaction_id, journal_position
    FROM clockgrove.member_feed_cursors
  ), keys AS (
    -- A cursor sorts after an event with the same pair: that event is at, not below, the cursor.
    SELECT tenant_id, world_id, timeline_id, transaction_id, position, 1 AS is_cursor,
      NULL::text AS event_id
    FROM cursors
    UNION ALL
    SELECT tenant_id, world_id, timeline_id, transaction_id, journal_position, 0, event_id
    FROM clockgrove.journal_events
  ), ranked AS (
    SELECT keys.*, count(*) FILTER (WHERE is_cursor = 1) OVER (
      PARTITION BY tenant_id, world_id, timeline_id
      ORDER BY transaction_id, position, is_cursor ROWS UNBOUNDED PRECEDING) AS cursors_at_or_below
    FROM keys
  ), rebased_events AS (
    UPDATE clockgrove.journal_events AS e
    SET transaction_id = r.cursors_at_or_below::text::xid8
    FROM ranked AS r
    WHERE r.is_cursor = 0 AND e.tenant_id = r.tenant_id AND e.event_id = r.event_id
  ), rebased_member_cursors AS (
    UPDATE clockgrove.member_feed_cursors AS c
    SET transaction_id = (r.cursors_at_or_below - 1)::text::xid8,
      journal_position = (SELECT coalesce(max(journal_position), 0) FROM clockgrove.journal_events)
    FROM ranked AS r
    WHERE r.is_cursor = 1 AND c.tenant_id = r.tenant_id AND c.world_id = r.world_id
      AND c.timeline_id = r.timeline_id AND c.transaction_id = r.transaction_id
      AND c.journal_position = r.position
  )
  UPDATE clockgrove.actor_activation_policies AS p
  SET event_cursor_transaction = (r.cursors_at_or_below - 1)::text::xid8,
    event_cursor = (SELECT coalesce(max(journal_position), 0) FROM clockgrove.journal_events)
  FROM ranked AS r
  WHERE r.is_cursor = 1 AND p.tenant_id = r.tenant_id AND p.world_id = r.world_id
    AND p.timeline_id = r.timeline_id AND p.event_cursor_transaction = r.transaction_id
    AND p.event_cursor = r.position;
  ALTER TABLE clockgrove.member_feed_cursors ENABLE TRIGGER guard_feed_cursor;
  -- What undo notes is keyed by the old cluster's transactions, so no act before here can go back.
  DELETE FROM clockgrove.undo_requests;
  DELETE FROM clockgrove.undo_points;
  DELETE FROM clockgrove.undo_images;
END;
$$;

CREATE FUNCTION clockgrove.record_world_reaction_dead_letter(dead_tenant_id text, dead_message_id text, dead_class text) RETURNS boolean
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH marked AS (
    UPDATE clockgrove.event_dispatches AS dispatch
       SET dead_letter_class = dead_class, dead_lettered_at = statement_timestamp()
     WHERE dispatch.tenant_id = dead_tenant_id AND dispatch.dispatch_id = dead_message_id
       AND dispatch.channel = 'world-reactions' AND dispatch.privacy_class = 'public_scene'
    RETURNING 1
  )
  SELECT count(*) = 1 FROM marked;
$$;

CREATE FUNCTION clockgrove.repair_world_reaction_publication(repair_world_id text, repair_timeline_id text, repair_space_id text, repair_message_id text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  dispatch clockgrove.event_dispatches%ROWTYPE;
  outcome text;
BEGIN
  IF NOT clockgrove.has_runtime_context(tenant) THEN
    RAISE EXCEPTION 'publication repair requires a tenant member' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO dispatch FROM clockgrove.event_dispatches AS candidate
   WHERE candidate.tenant_id = tenant AND candidate.dispatch_id = repair_message_id
     AND candidate.channel = 'world-reactions' AND candidate.world_id = repair_world_id
     AND candidate.timeline_id = repair_timeline_id AND candidate.space_id = repair_space_id
     AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
   FOR UPDATE;
  IF NOT FOUND THEN
    outcome := 'not-found';
  ELSIF dispatch.status <> 'failed' OR dispatch.consumed_at IS NOT NULL THEN
    outcome := 'not-failed';
  ELSE
    UPDATE clockgrove.event_dispatches
       SET status = 'pending', lease_owner = NULL, next_attempt_at = statement_timestamp(),
           settled_at = NULL
     WHERE tenant_id = tenant AND dispatch_id = repair_message_id;
    outcome := 'repaired';
  END IF;
  PERFORM clockgrove.record_runtime_operator_action(
    repair_world_id, repair_timeline_id, repair_space_id, 'repair-publication', repair_message_id,
    'allow', outcome
  );
  RETURN outcome;
END;
$$;

CREATE FUNCTION clockgrove.retire_refused_change_sets() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  DELETE FROM clockgrove.document_change_sets AS expired
   WHERE expired.tenant_id = NEW.tenant_id
     AND expired.change_set_id IN (
       SELECT candidate.change_set_id FROM clockgrove.document_change_sets AS candidate
        WHERE candidate.tenant_id = NEW.tenant_id AND candidate.status = 'refused'
          AND candidate.created_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.created_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     );
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.runtime_activation_authorized(t text, w text, tl text, s text, p text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (SELECT 1 FROM clockgrove.world_memberships m
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s AND m.principal_id=p
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND m.privacy_ceiling->'allowedCategories' ? 'conversation')
$$;

CREATE FUNCTION clockgrove.runtime_actor_participant(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text, doc text DEFAULT NULL, revision integer DEFAULT NULL) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT (doc IS NULL OR clockgrove.document_death_accessible(
    row_tenant_id,row_world_id,row_timeline_id,row_actor_id,doc,revision)) AND EXISTS (
    SELECT 1 FROM clockgrove.conversation_sessions AS session
      JOIN clockgrove.conversation_participants AS participant
        ON participant.tenant_id = session.tenant_id AND participant.session_id = session.session_id
     WHERE session.tenant_id = row_tenant_id AND session.world_id = row_world_id
       AND session.timeline_id = row_timeline_id AND session.actor_id = row_actor_id
       AND session.state <> 'deleted'
       AND participant.principal_id = clockgrove.runtime_principal_id()
       AND clockgrove.runtime_space_caller(session.tenant_id, session.world_id, session.timeline_id, session.space_id)
  )
$$;

CREATE FUNCTION clockgrove.world_reaction_principal(p_tenant text, p_dispatch text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT principal.principal_id
    FROM clockgrove.event_dispatches AS dispatch
    JOIN clockgrove.tenant_principals AS principal
      ON principal.tenant_id = dispatch.tenant_id AND principal.system_world_id = dispatch.world_id
   WHERE dispatch.tenant_id = p_tenant AND dispatch.dispatch_id = p_dispatch
     AND dispatch.channel = 'world-reactions' AND dispatch.privacy_class = 'public_scene'
$$;

CREATE TABLE clockgrove.actor_activation_policies (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    configurations jsonb DEFAULT '[]'::jsonb NOT NULL,
    allow_model boolean DEFAULT false NOT NULL,
    model_budget integer DEFAULT 0 NOT NULL,
    model_calls_reserved integer DEFAULT 0 NOT NULL,
    event_cursor bigint DEFAULT 0 NOT NULL,
    receipt_count integer DEFAULT 0 NOT NULL,
    event_cursor_transaction xid8 DEFAULT '0'::xid8 NOT NULL,
    revoked_capabilities text[] DEFAULT '{}'::text[] NOT NULL,
    budget_period_ms bigint DEFAULT 3600000 NOT NULL,
    wake_limit integer DEFAULT 120 NOT NULL,
    period_index bigint DEFAULT 0 NOT NULL,
    period_wakes integer DEFAULT 0 NOT NULL,
    perception_cursor bigint DEFAULT 0 NOT NULL,
    CONSTRAINT actor_activation_policies_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_activation_policies_budget_period_ms_check CHECK (((budget_period_ms >= 60000) AND (budget_period_ms <= '2592000000'::bigint))),
    CONSTRAINT actor_activation_policies_configurations_check CHECK (((jsonb_typeof(configurations) = 'array'::text) AND (jsonb_array_length(configurations) <= 64) AND (octet_length((configurations)::text) <= 1048576))),
    CONSTRAINT actor_activation_policies_cursor_not_ahead CHECK ((event_cursor_transaction <= pg_current_xact_id())),
    CONSTRAINT actor_activation_policies_event_cursor_check CHECK ((event_cursor >= 0)),
    CONSTRAINT actor_activation_policies_model_budget_check CHECK (((model_budget >= 0) AND (model_budget <= 1000))),
    CONSTRAINT actor_activation_policies_model_calls_reserved_check CHECK (((model_calls_reserved >= 0) AND (model_calls_reserved <= 1000))),
    CONSTRAINT actor_activation_policies_perception_cursor_check CHECK ((perception_cursor >= 0)),
    CONSTRAINT actor_activation_policies_period_index_check CHECK ((period_index >= 0)),
    CONSTRAINT actor_activation_policies_period_wakes_check CHECK ((period_wakes >= 0)),
    CONSTRAINT actor_activation_policies_receipt_count_check CHECK ((receipt_count >= 0)),
    CONSTRAINT actor_activation_policies_revoked_capabilities_check CHECK ((cardinality(revoked_capabilities) <= 32)),
    CONSTRAINT actor_activation_policies_wake_limit_check CHECK (((wake_limit >= 1) AND (wake_limit <= 10000)))
);

ALTER TABLE ONLY clockgrove.actor_activation_policies FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_activations (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    causal_root text NOT NULL,
    activation_id text NOT NULL,
    principal_id text NOT NULL,
    configuration_id text NOT NULL,
    reason jsonb NOT NULL,
    evidence text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    input text NOT NULL,
    leader boolean DEFAULT true NOT NULL,
    has_reservation boolean DEFAULT false NOT NULL,
    model_epoch bigint DEFAULT 0 NOT NULL,
    status text NOT NULL,
    outcome text NOT NULL,
    delivery_intent jsonb,
    admitted_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_activations_activation_id_check CHECK (((octet_length(activation_id) >= 1) AND (octet_length(activation_id) <= 128))),
    CONSTRAINT actor_activations_causal_root_check CHECK (((octet_length(causal_root) >= 1) AND (octet_length(causal_root) <= 1024))),
    CONSTRAINT actor_activations_configuration_id_check CHECK (((octet_length(configuration_id) >= 1) AND (octet_length(configuration_id) <= 128))),
    CONSTRAINT actor_activations_delivery_intent_check CHECK (((delivery_intent IS NULL) OR (((jsonb_typeof(delivery_intent) = 'object'::text) AND (delivery_intent ?& ARRAY['urgency'::text, 'quietHoursBehavior'::text]) AND ((delivery_intent - ARRAY['urgency'::text, 'quietHoursBehavior'::text]) = '{}'::jsonb) AND ((delivery_intent ->> 'urgency'::text) = ANY (ARRAY['normal'::text, 'urgent'::text])) AND ((delivery_intent ->> 'quietHoursBehavior'::text) = ANY (ARRAY['delay'::text, 'silent'::text, 'reject'::text]))) IS TRUE))),
    CONSTRAINT actor_activations_evidence_check CHECK ((octet_length(evidence) <= 8192)),
    CONSTRAINT actor_activations_input_check CHECK ((octet_length(input) <= 1024)),
    CONSTRAINT actor_activations_model_epoch_check CHECK ((model_epoch >= 0)),
    CONSTRAINT actor_activations_outcome_check CHECK ((octet_length(outcome) <= 128)),
    CONSTRAINT actor_activations_reason_check CHECK ((octet_length((reason)::text) <= 4096)),
    CONSTRAINT actor_activations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'noop'::text, 'deferred'::text])))
);

ALTER TABLE ONLY clockgrove.actor_activations FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_document_versions (
    tenant_id text NOT NULL,
    document_id text NOT NULL,
    version integer NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text,
    audience_kind text,
    audience_id text,
    scope_space_id text,
    session_id text,
    state text NOT NULL,
    content text NOT NULL,
    byte_length integer NOT NULL,
    source_hash text NOT NULL,
    change_set_id text NOT NULL,
    summary_evidence jsonb,
    summary_withheld boolean DEFAULT false NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_document_versions_byte_length_check CHECK (((byte_length >= 0) AND (byte_length <= 8192))),
    CONSTRAINT actor_document_versions_hash CHECK ((source_hash = encode(sha256(convert_to(content, 'UTF8'::name)), 'hex'::text))),
    CONSTRAINT actor_document_versions_privacy_class_check CHECK ((actor_id IS NOT NULL AND privacy_class='private_cognition') OR (actor_id IS NULL AND privacy_class='public_scene')),
    CONSTRAINT actor_document_versions_size CHECK ((byte_length = octet_length(content))),
    CONSTRAINT actor_document_versions_state_check CHECK ((state = ANY (ARRAY['active'::text, 'archived'::text]))),
    CONSTRAINT actor_document_versions_version_check CHECK (((version >= 1) AND (version <= 1000))),
    CONSTRAINT actor_document_versions_scope CHECK ((actor_id IS NOT NULL AND audience_kind IS NULL AND audience_id IS NULL AND scope_space_id IS NULL) OR (actor_id IS NULL AND audience_kind IS NOT NULL AND audience_kind IN ('family','space','world') AND audience_id IS NOT NULL AND octet_length(audience_id) BETWEEN 1 AND 1024 AND scope_space_id IS NOT NULL AND octet_length(scope_space_id) BETWEEN 1 AND 1024))
);

ALTER TABLE ONLY clockgrove.actor_document_versions FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_documents (
    tenant_id text NOT NULL,
    document_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text,
    audience_kind text,
    audience_id text,
    scope_space_id text,
    path text NOT NULL,
    kind text NOT NULL,
    write_class text NOT NULL,
    session_id text,
    state text DEFAULT 'active'::text NOT NULL,
    current_version integer DEFAULT 0 NOT NULL,
    privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_documents_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_documents_current_version_check CHECK (((current_version >= 0) AND (current_version <= 1000))),
    CONSTRAINT actor_documents_document_id_check CHECK (((octet_length(document_id) >= 1) AND (octet_length(document_id) <= 128))),
    CONSTRAINT actor_documents_kind CHECK ((kind =
CASE
    WHEN (path = 'identity.md'::text) THEN 'identity'::text
    WHEN (path = 'policy.md'::text) THEN 'policy'::text
    WHEN (path = 'goals.md'::text) THEN 'goals'::text
    WHEN (path = 'working-context.md'::text) THEN 'working_context'::text
    WHEN (path ~ '^field-guides/[a-z0-9-]{1,64}\.md$'::text) THEN 'field-guide'::text
    WHEN (path ~ '^summaries/[a-z0-9-]{1,64}\.md$'::text) THEN 'summary'::text
    WHEN (path ~ '^skills/[a-z0-9-]{1,64}/SKILL\.md$'::text) THEN 'skill'::text
    ELSE 'session_summary'::text
END)),
    CONSTRAINT actor_documents_kind_check CHECK ((kind = ANY (ARRAY['identity'::text, 'policy'::text, 'goals'::text, 'skill'::text, 'working_context'::text, 'session_summary'::text, 'summary'::text, 'field-guide'::text]))),
    CONSTRAINT actor_documents_path_check CHECK ((path ~ '^field-guides/[a-z0-9-]{1,64}\.md$') OR ((path = ANY (ARRAY['identity.md'::text, 'policy.md'::text, 'goals.md'::text, 'working-context.md'::text])) OR (path ~ '^summaries/[a-z0-9-]{1,64}\.md$'::text) OR (path ~ '^skills/[a-z0-9-]{1,64}/SKILL\.md$'::text) OR (path ~ '^sessions/[A-Za-z0-9._:-]{1,255}/summary\.md$'::text))),
    CONSTRAINT actor_documents_privacy_class_check CHECK ((actor_id IS NOT NULL AND privacy_class='private_cognition') OR (actor_id IS NULL AND privacy_class='public_scene')),
    CONSTRAINT actor_documents_session CHECK ((((kind = 'session_summary'::text) = (session_id IS NOT NULL)) AND ((session_id IS NULL) OR (path = (('sessions/'::text || session_id) || '/summary.md'::text))))),
    CONSTRAINT actor_documents_state_check CHECK ((state = ANY (ARRAY['active'::text, 'archived'::text]))),
    CONSTRAINT actor_documents_write_class CHECK ((write_class =
CASE kind
    WHEN 'identity'::text THEN 'protected'::text
    WHEN 'policy'::text THEN 'protected'::text
    WHEN 'goals'::text THEN 'governed'::text
    WHEN 'skill'::text THEN 'governed'::text
    WHEN 'summary'::text THEN 'governed'::text
    WHEN 'field-guide'::text THEN 'governed'::text
    ELSE 'actor_writable'::text
END)),
    CONSTRAINT actor_documents_write_class_check CHECK ((write_class = ANY (ARRAY['protected'::text, 'governed'::text, 'actor_writable'::text]))),
    CONSTRAINT actor_documents_scope CHECK ((actor_id IS NOT NULL AND audience_kind IS NULL AND audience_id IS NULL AND scope_space_id IS NULL) OR (actor_id IS NULL AND audience_kind IS NOT NULL AND audience_kind IN ('family','space','world') AND audience_id IS NOT NULL AND octet_length(audience_id) BETWEEN 1 AND 1024 AND scope_space_id IS NOT NULL AND octet_length(scope_space_id) BETWEEN 1 AND 1024)),
    CONSTRAINT actor_documents_shared_summary CHECK (actor_id IS NOT NULL OR (kind='summary' AND write_class='governed' AND session_id IS NULL))
);

ALTER TABLE ONLY clockgrove.actor_documents FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_process_segments (
    tenant_id text NOT NULL,
    process_id text NOT NULL,
    segment integer NOT NULL,
    lease_epoch bigint NOT NULL,
    lease_holder text NOT NULL,
    from_checkpoint integer NOT NULL,
    to_checkpoint integer NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT actor_process_segments_from_checkpoint_check CHECK ((from_checkpoint >= 0)),
    CONSTRAINT actor_process_segments_lease_epoch_check CHECK ((lease_epoch >= 1)),
    CONSTRAINT actor_process_segments_lease_holder_check CHECK (((octet_length(lease_holder) >= 1) AND (octet_length(lease_holder) <= 256))),
    CONSTRAINT actor_process_segments_progress CHECK ((to_checkpoint > from_checkpoint)),
    CONSTRAINT actor_process_segments_segment_check CHECK (((segment >= 1) AND (segment <= 64)))
);

ALTER TABLE ONLY clockgrove.actor_process_segments FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.actor_processes (
    tenant_id text NOT NULL,
    process_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    objective text NOT NULL,
    target integer NOT NULL,
    checkpoint integer DEFAULT 0 NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    lease_epoch bigint DEFAULT 0 NOT NULL,
    lease_holder text,
    segments integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    mode text DEFAULT 'reactive'::text NOT NULL,
    segment_limit integer DEFAULT 64 NOT NULL,
    step_limit integer DEFAULT 10000 NOT NULL,
    CONSTRAINT actor_processes_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_processes_check CHECK (((checkpoint >= 0) AND (checkpoint <= target))),
    CONSTRAINT actor_processes_completed CHECK (((state = 'completed'::text) = (checkpoint = target))),
    CONSTRAINT actor_processes_lease_epoch_check CHECK ((lease_epoch >= 0)),
    CONSTRAINT actor_processes_lease_holder_check CHECK (((octet_length(lease_holder) >= 1) AND (octet_length(lease_holder) <= 256))),
    CONSTRAINT actor_processes_mode_check CHECK ((mode = ANY (ARRAY['reactive'::text, 'scheduled'::text, 'continuously_eligible'::text]))),
    CONSTRAINT actor_processes_objective_check CHECK ((objective = 'fixture-tally'::text)),
    CONSTRAINT actor_processes_process_id_check CHECK (((octet_length(process_id) >= 1) AND (octet_length(process_id) <= 256))),
    CONSTRAINT actor_processes_segment_limit_check CHECK (((segment_limit >= 1) AND (segment_limit <= 64))),
    CONSTRAINT actor_processes_segments_check CHECK (((segments >= 0) AND (segments <= 64))),
    CONSTRAINT actor_processes_state_check CHECK ((state = ANY (ARRAY['active'::text, 'completed'::text]))),
    CONSTRAINT actor_processes_step_limit_check CHECK (((step_limit >= 1) AND (step_limit <= 10000))),
    CONSTRAINT actor_processes_target_check CHECK (((target >= 1) AND (target <= 10000)))
);

ALTER TABLE ONLY clockgrove.actor_processes FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.agent_runs (
    tenant_id text NOT NULL,
    run_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    session_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    persona_id text NOT NULL,
    activation text NOT NULL,
    input_message_id text NOT NULL,
    parent_run_id text,
    parent_step integer,
    root_run_id text NOT NULL,
    model text NOT NULL,
    prompt_version text NOT NULL,
    input_revision integer NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    outcome_code text,
    turn integer,
    summary text NOT NULL,
    prompt_artifact_id text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    started_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    ended_at timestamp with time zone,
    prompt_privacy_class text DEFAULT 'conversation'::text NOT NULL,
    CONSTRAINT agent_runs_activation_check CHECK ((activation = 'conversation_message'::text)),
    CONSTRAINT agent_runs_input_message_id_check CHECK (((octet_length(input_message_id) >= 1) AND (octet_length(input_message_id) <= 1030))),
    CONSTRAINT agent_runs_input_revision_check CHECK ((input_revision >= 0)),
    CONSTRAINT agent_runs_model_check CHECK (((octet_length(model) >= 1) AND (octet_length(model) <= 128))),
    CONSTRAINT agent_runs_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT agent_runs_parent CHECK (((parent_run_id IS NULL) = (parent_step IS NULL))),
    CONSTRAINT agent_runs_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT agent_runs_prompt_privacy_class_check CHECK ((prompt_privacy_class = ANY (ARRAY['conversation'::text, 'private_cognition'::text]))),
    CONSTRAINT agent_runs_prompt_version_check CHECK (((octet_length(prompt_version) >= 1) AND (octet_length(prompt_version) <= 128))),
    CONSTRAINT agent_runs_run_id_check CHECK (((octet_length(run_id) >= 1) AND (octet_length(run_id) <= 1024))),
    CONSTRAINT agent_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'abandoned'::text, 'superseded'::text]))),
    CONSTRAINT agent_runs_summary_check CHECK (((octet_length(summary) >= 1) AND (octet_length(summary) <= 256))),
    CONSTRAINT agent_runs_terminal CHECK (((status = 'running'::text) = (ended_at IS NULL))),
    CONSTRAINT agent_runs_turn CHECK (((status = 'completed'::text) OR (turn IS NULL))),
    CONSTRAINT agent_runs_turn_check CHECK (((turn >= 1) AND (turn <= 500)))
);

ALTER TABLE ONLY clockgrove.agent_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.document_change_sets (
    tenant_id text NOT NULL,
    change_set_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text,
    audience_kind text,
    audience_id text,
    scope_space_id text,
    proposer text NOT NULL,
    principal_id text NOT NULL,
    persona_id text,
    run_id text,
    session_id text,
    status text NOT NULL,
    refusal_code text,
    refused_operation integer,
    operation_count integer NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT document_change_sets_change_set_id_check CHECK (((octet_length(change_set_id) >= 1) AND (octet_length(change_set_id) <= 128))),
    CONSTRAINT document_change_sets_model CHECK ((((proposer = 'model'::text) = (run_id IS NOT NULL)) AND ((run_id IS NULL) = (session_id IS NULL)))),
    CONSTRAINT document_change_sets_operation_count_check CHECK (((operation_count >= 1) AND (operation_count <= 64))),
    CONSTRAINT document_change_sets_proposer_check CHECK ((proposer = ANY (ARRAY['operator'::text, 'model'::text]))),
    CONSTRAINT document_change_sets_refusal CHECK (((status = 'refused'::text) = (refusal_code IS NOT NULL))),
    CONSTRAINT document_change_sets_refusal_code_check CHECK ((refusal_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT document_change_sets_refused_operation_check CHECK (((refused_operation >= 1) AND (refused_operation <= 64))),
    CONSTRAINT document_change_sets_status_check CHECK ((status = ANY (ARRAY['committed'::text, 'refused'::text]))),
    CONSTRAINT document_change_sets_scope CHECK ((actor_id IS NOT NULL AND audience_kind IS NULL AND audience_id IS NULL AND scope_space_id IS NULL) OR (actor_id IS NULL AND audience_kind IS NOT NULL AND audience_kind IN ('family','space','world') AND audience_id IS NOT NULL AND octet_length(audience_id) BETWEEN 1 AND 1024 AND scope_space_id IS NOT NULL AND octet_length(scope_space_id) BETWEEN 1 AND 1024))
);

ALTER TABLE ONLY clockgrove.document_change_sets FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.run_steps (
    tenant_id text NOT NULL,
    run_id text NOT NULL,
    session_id text NOT NULL,
    step integer NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    outcome_code text,
    model text,
    tool text,
    command_id text,
    output_message_id text,
    input_artifact_id text,
    output_artifact_id text,
    input_tokens integer,
    output_tokens integer,
    cost_microusd bigint,
    summary text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    started_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    ended_at timestamp with time zone,
    input_privacy_class text DEFAULT 'conversation'::text NOT NULL,
    tool_evidence jsonb,
    capability_evidence jsonb,
    cached_input_tokens integer,
    cache_write_input_tokens integer,
    reasoning_tokens integer,
    model_calls integer,
    evaluation_id text,
    policy_proposal_hash text,
    CONSTRAINT run_steps_policy_proposal_hash_check CHECK (policy_proposal_hash IS NULL OR (kind = 'policy_evaluation' AND outcome_code = 'evaluated' AND policy_proposal_hash ~ '^[0-9a-f]{64}$')),
    CONSTRAINT run_steps_evaluation_id_unique UNIQUE (tenant_id, evaluation_id),
    CONSTRAINT run_steps_evaluation_id_check CHECK (evaluation_id IS NULL OR evaluation_id ~ '^policy-evaluation:[0-9a-f]{64}$'),
    CONSTRAINT run_steps_policy_evaluation_check CHECK ((kind = 'policy_evaluation') = (evaluation_id IS NOT NULL) AND (kind <> 'policy_evaluation' OR (input_artifact_id IS NOT NULL AND input_privacy_class IS NOT NULL AND input_privacy_class = 'private_cognition' AND outcome_code IS NOT NULL AND outcome_code IN ('evaluated','novel','stale','expired','retired') AND status = 'succeeded' AND model_calls IS NOT NULL AND model_calls = 0))),
    CONSTRAINT run_steps_cache_write_input_tokens_check CHECK ((cache_write_input_tokens >= 0)),
    CONSTRAINT run_steps_cached_input_tokens_check CHECK ((cached_input_tokens >= 0)),
    CONSTRAINT run_steps_capability_evidence_check CHECK (((capability_evidence IS NULL) OR ((jsonb_typeof(capability_evidence) = 'object'::text) AND (octet_length((capability_evidence)::text) <= 16384)))),
    CONSTRAINT run_steps_cost_microusd_check CHECK ((cost_microusd >= 0)),
    CONSTRAINT run_steps_input_privacy_class_check CHECK ((input_privacy_class = ANY (ARRAY['conversation'::text, 'private_cognition'::text]))),
    CONSTRAINT run_steps_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT run_steps_kind_check CHECK ((kind = ANY (ARRAY['context_retrieval'::text, 'model_attempt'::text, 'policy_evaluation'::text, 'policy_shadow'::text, 'tool_proposal'::text, 'approval'::text, 'tool_execution'::text, 'world_command_proposal'::text, 'validation'::text, 'commit'::text, 'delivery'::text]))),
    CONSTRAINT run_steps_model_calls_check CHECK (((model_calls >= 0) AND (model_calls <= 32))),
    CONSTRAINT run_steps_model_check CHECK (((octet_length(model) >= 1) AND (octet_length(model) <= 128))),
    CONSTRAINT run_steps_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT run_steps_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT run_steps_privacy_class_check CHECK ((privacy_class = 'conversation'::text) OR (kind = 'policy_shadow' AND privacy_class = 'private_cognition')),
    CONSTRAINT run_steps_reasoning_tokens_check CHECK ((reasoning_tokens >= 0)),
    CONSTRAINT run_steps_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'abandoned'::text, 'superseded'::text]))),
    CONSTRAINT run_steps_step_check CHECK (((step >= 1) AND (step <= 32))),
    CONSTRAINT run_steps_summary_check CHECK (((octet_length(summary) >= 1) AND (octet_length(summary) <= 256))),
    CONSTRAINT run_steps_terminal CHECK (((status = 'running'::text) = (ended_at IS NULL))),
    CONSTRAINT run_steps_tool_check CHECK (((octet_length(tool) >= 1) AND (octet_length(tool) <= 4096))),
    CONSTRAINT run_steps_tool_evidence_check CHECK (((tool_evidence IS NULL) OR ((jsonb_typeof(tool_evidence) = 'object'::text) AND (octet_length((tool_evidence)::text) <= 16384))))
);

ALTER TABLE ONLY clockgrove.run_steps FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.actor_activation_policies
    ADD CONSTRAINT actor_activation_policies_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id);

ALTER TABLE ONLY clockgrove.actor_activations
    ADD CONSTRAINT actor_activations_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id, causal_root);

ALTER TABLE ONLY clockgrove.actor_document_versions
    ADD CONSTRAINT actor_document_versions_pkey PRIMARY KEY (tenant_id, document_id, version);

ALTER TABLE ONLY clockgrove.actor_documents
    ADD CONSTRAINT actor_documents_pkey PRIMARY KEY (tenant_id, document_id);

ALTER TABLE ONLY clockgrove.actor_documents
    ADD CONSTRAINT actor_documents_tenant_id_world_id_timeline_id_actor_id_pat_key UNIQUE (tenant_id, world_id, timeline_id, actor_id, path);
CREATE UNIQUE INDEX actor_documents_shared_scope ON clockgrove.actor_documents (tenant_id,world_id,timeline_id,audience_kind,audience_id,path) WHERE actor_id IS NULL;

ALTER TABLE ONLY clockgrove.actor_process_segments
    ADD CONSTRAINT actor_process_segments_pkey PRIMARY KEY (tenant_id, process_id, segment);

ALTER TABLE ONLY clockgrove.actor_processes
    ADD CONSTRAINT actor_processes_pkey PRIMARY KEY (tenant_id, process_id);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_pkey PRIMARY KEY (tenant_id, run_id);

ALTER TABLE ONLY clockgrove.document_change_sets
    ADD CONSTRAINT document_change_sets_pkey PRIMARY KEY (tenant_id, change_set_id);

ALTER TABLE ONLY clockgrove.document_change_sets
    ADD CONSTRAINT document_change_sets_tenant_id_run_id_key UNIQUE (tenant_id, run_id);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_pkey PRIMARY KEY (tenant_id, run_id, step);

CREATE INDEX actor_activations_activation ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id, activation_id);

CREATE INDEX actor_activations_deferred ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id, admitted_at) WHERE ((status = 'deferred'::text) AND (outcome <> 'budget_exhausted'::text) AND ("left"(causal_root, 9) <> 'schedule:'::text));

CREATE INDEX actor_activations_deferred_schedule ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id) WHERE ((status = 'deferred'::text) AND ("left"(causal_root, 9) = 'schedule:'::text));

CREATE INDEX actor_activations_exhausted ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id, admitted_at) WHERE ((status = 'deferred'::text) AND (outcome = 'budget_exhausted'::text) AND ("left"(causal_root, 9) <> 'schedule:'::text));

CREATE INDEX actor_activations_pending ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id) WHERE (status = 'pending'::text);

CREATE INDEX actor_activations_settled ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, actor_id, admitted_at) WHERE (status = ANY (ARRAY['completed'::text, 'noop'::text]));

CREATE INDEX actor_activations_turn ON clockgrove.actor_activations USING btree (tenant_id, world_id, timeline_id, session_id, message_id);

CREATE INDEX agent_runs_root ON clockgrove.agent_runs USING btree (tenant_id, root_run_id);

CREATE INDEX agent_runs_session ON clockgrove.agent_runs USING btree (tenant_id, session_id, input_message_id);

CREATE INDEX agent_runs_world ON clockgrove.agent_runs USING btree (tenant_id, world_id, timeline_id, started_at DESC, run_id);

CREATE INDEX document_change_sets_refused ON clockgrove.document_change_sets USING btree (tenant_id, created_at) WHERE (status = 'refused'::text);

CREATE INDEX run_steps_command ON clockgrove.run_steps USING btree (tenant_id, command_id) WHERE (command_id IS NOT NULL);

CREATE INDEX run_steps_output_message ON clockgrove.run_steps USING btree (tenant_id, session_id, output_message_id) WHERE (output_message_id IS NOT NULL);

CREATE TRIGGER actor_activation_policies_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.actor_activation_policies FOR EACH STATEMENT WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_activations_bound BEFORE INSERT ON clockgrove.actor_activations FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_actor_activation();

CREATE TRIGGER actor_activations_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.actor_activations FOR EACH STATEMENT WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_activations_session BEFORE UPDATE ON clockgrove.actor_activations FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_activation_session();

CREATE TRIGGER actor_activations_terminal BEFORE UPDATE ON clockgrove.actor_activations FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_activation_status();

CREATE TRIGGER actor_document_versions_guard BEFORE INSERT ON clockgrove.actor_document_versions FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_actor_document_version();

CREATE TRIGGER actor_document_versions_no_delete BEFORE DELETE ON clockgrove.actor_document_versions FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_document_versions_no_truncate BEFORE TRUNCATE ON clockgrove.actor_document_versions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_documents_guard BEFORE INSERT ON clockgrove.actor_documents FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_actor_document();

CREATE TRIGGER actor_documents_no_delete BEFORE DELETE ON clockgrove.actor_documents FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_documents_no_truncate BEFORE TRUNCATE ON clockgrove.actor_documents FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_process_segments_append BEFORE INSERT ON clockgrove.actor_process_segments FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.append_actor_process_segment();

CREATE TRIGGER actor_process_segments_immutable BEFORE UPDATE ON clockgrove.actor_process_segments FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_process_segments_no_delete BEFORE DELETE ON clockgrove.actor_process_segments FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_process_segments_no_truncate BEFORE TRUNCATE ON clockgrove.actor_process_segments FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_processes_guard BEFORE INSERT OR UPDATE ON clockgrove.actor_processes FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_actor_process();

CREATE TRIGGER actor_processes_no_delete BEFORE DELETE ON clockgrove.actor_processes FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_processes_no_truncate BEFORE TRUNCATE ON clockgrove.actor_processes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER agent_runs_guard BEFORE INSERT OR UPDATE ON clockgrove.agent_runs FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_agent_run();

CREATE TRIGGER agent_runs_no_delete BEFORE DELETE ON clockgrove.agent_runs FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER agent_runs_no_truncate BEFORE TRUNCATE ON clockgrove.agent_runs FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER document_change_sets_no_truncate BEFORE TRUNCATE ON clockgrove.document_change_sets FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER document_change_sets_retire AFTER INSERT ON clockgrove.document_change_sets FOR EACH ROW WHEN (NOT clockgrove.taking_back() AND (new.status = 'refused'::text)) EXECUTE FUNCTION clockgrove.retire_refused_change_sets();

CREATE TRIGGER partition_catch_up_guard BEFORE INSERT OR UPDATE ON clockgrove.partition_states FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_catch_up_link();

CREATE TRIGGER run_steps_guard BEFORE INSERT OR UPDATE ON clockgrove.run_steps FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_run_step();

CREATE TRIGGER run_steps_no_delete BEFORE DELETE ON clockgrove.run_steps FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER run_steps_no_truncate BEFORE TRUNCATE ON clockgrove.run_steps FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.actor_activations
    ADD CONSTRAINT actor_activations_tenant_id_world_id_timeline_id_actor_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, actor_id) REFERENCES clockgrove.actor_activation_policies(tenant_id, world_id, timeline_id, actor_id);

ALTER TABLE ONLY clockgrove.actor_document_versions
    ADD CONSTRAINT actor_document_versions_tenant_id_change_set_id_fkey FOREIGN KEY (tenant_id, change_set_id) REFERENCES clockgrove.document_change_sets(tenant_id, change_set_id);

ALTER TABLE ONLY clockgrove.actor_document_versions
    ADD CONSTRAINT actor_document_versions_tenant_id_document_id_fkey FOREIGN KEY (tenant_id, document_id) REFERENCES clockgrove.actor_documents(tenant_id, document_id);

ALTER TABLE ONLY clockgrove.actor_documents
    ADD CONSTRAINT actor_documents_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.actor_process_segments
    ADD CONSTRAINT actor_process_segments_tenant_id_process_id_fkey FOREIGN KEY (tenant_id, process_id) REFERENCES clockgrove.actor_processes(tenant_id, process_id);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_tenant_id_parent_run_id_parent_step_fkey FOREIGN KEY (tenant_id, parent_run_id, parent_step) REFERENCES clockgrove.run_steps(tenant_id, run_id, step);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_tenant_id_prompt_artifact_id_prompt_privacy_cla_fkey FOREIGN KEY (tenant_id, prompt_artifact_id, prompt_privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_tenant_id_root_run_id_fkey FOREIGN KEY (tenant_id, root_run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE ONLY clockgrove.document_change_sets
    ADD CONSTRAINT document_change_sets_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_tenant_id_command_id_fkey FOREIGN KEY (tenant_id, command_id) REFERENCES clockgrove.command_receipts(tenant_id, command_id);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_tenant_id_input_artifact_id_input_privacy_class_fkey FOREIGN KEY (tenant_id, input_artifact_id, input_privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_tenant_id_output_artifact_id_privacy_class_fkey FOREIGN KEY (tenant_id, output_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE clockgrove.actor_activation_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_activations ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_document_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_documents ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_process_segments ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_processes ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.agent_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY change_set_reader ON clockgrove.document_change_sets FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, 'private_cognition'::text) OR clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text) OR (clockgrove.has_runtime_context(tenant_id) AND (principal_id = clockgrove.runtime_principal_id()))));

ALTER TABLE clockgrove.document_change_sets ENABLE ROW LEVEL SECURITY;

CREATE POLICY participant_isolation ON clockgrove.actor_activation_policies USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_activation_authorized(tenant_id, world_id, timeline_id, space_id, principal_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_activation_authorized(tenant_id, world_id, timeline_id, space_id, principal_id)));

CREATE POLICY participant_isolation ON clockgrove.actor_activations USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_activation_authorized(tenant_id, world_id, timeline_id, space_id, principal_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_activation_authorized(tenant_id, world_id, timeline_id, space_id, principal_id)));

ALTER TABLE clockgrove.run_steps ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove.actor_process_segments USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.actor_processes USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

REVOKE ALL ON FUNCTION clockgrove.activation_event_subscribers(t text, w text, tl text, event_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.activation_event_subscribers(t text, w text, tl text, event_types text[]) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.activation_model_gate(t text, w text, tl text, a text, p text, sid text, mid text, epoch bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.activation_model_gate(t text, w text, tl text, a text, p text, sid text, mid text, epoch bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.actor_capability_policy(t text, w text, tl text, a text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_capability_policy(t text, w text, tl text, a text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.append_actor_process_segment() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.consume_world_reaction(envelope jsonb, replayed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.consume_world_reaction(envelope jsonb, replayed boolean) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.due_world_reaction_principals(p_tenant text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.due_world_reaction_principals(p_tenant text, p_limit integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_activation_session() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_activation_status() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_activation() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_document() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_document_version() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_actor_process() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_agent_run() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_run_step() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.open_catch_up_operations(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.open_catch_up_operations(p_limit integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.read_catch_up_operation(p_tenant text, p_world text, p_timeline text, p_space text, p_run text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.read_catch_up_operation(p_tenant text, p_world text, p_timeline text, p_space text, p_run text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.rebase_activation_order() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_world_reaction_dead_letter(dead_tenant_id text, dead_message_id text, dead_class text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_world_reaction_dead_letter(dead_tenant_id text, dead_message_id text, dead_class text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.repair_world_reaction_publication(repair_world_id text, repair_timeline_id text, repair_space_id text, repair_message_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.repair_world_reaction_publication(repair_world_id text, repair_timeline_id text, repair_space_id text, repair_message_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.retire_refused_change_sets() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.runtime_activation_authorized(t text, w text, tl text, s text, p text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_activation_authorized(t text, w text, tl text, s text, p text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_actor_participant(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text, doc text, revision integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_actor_participant(row_tenant_id text, row_world_id text, row_timeline_id text, row_actor_id text, doc text, revision integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.world_reaction_principal(p_tenant text, p_dispatch text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.world_reaction_principal(p_tenant text, p_dispatch text) TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(configurations) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(allow_model) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(model_budget) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(model_calls_reserved) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(event_cursor) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(receipt_count) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(event_cursor_transaction) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(revoked_capabilities) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(budget_period_ms) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(wake_limit) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(period_index) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT UPDATE(period_wakes) ON TABLE clockgrove.actor_activation_policies TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_activations TO clockgrove_runtime;

GRANT UPDATE(session_id) ON TABLE clockgrove.actor_activations TO clockgrove_runtime;

GRANT UPDATE(status) ON TABLE clockgrove.actor_activations TO clockgrove_runtime;

GRANT UPDATE(outcome) ON TABLE clockgrove.actor_activations TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_document_versions TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_documents TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_process_segments TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.actor_processes TO clockgrove_runtime;

GRANT UPDATE(lease_epoch) ON TABLE clockgrove.actor_processes TO clockgrove_runtime;

GRANT UPDATE(lease_holder) ON TABLE clockgrove.actor_processes TO clockgrove_runtime;

GRANT UPDATE(updated_at) ON TABLE clockgrove.actor_processes TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.agent_runs TO clockgrove_runtime;

GRANT UPDATE(status) ON TABLE clockgrove.agent_runs TO clockgrove_runtime;

GRANT UPDATE(outcome_code) ON TABLE clockgrove.agent_runs TO clockgrove_runtime;

GRANT UPDATE(turn) ON TABLE clockgrove.agent_runs TO clockgrove_runtime;

GRANT UPDATE(ended_at) ON TABLE clockgrove.agent_runs TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.document_change_sets TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(status) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(outcome_code) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(command_id) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(output_message_id) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(output_artifact_id) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(input_tokens) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(output_tokens) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(cost_microusd) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(summary) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(ended_at) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(cached_input_tokens) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(cache_write_input_tokens) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(reasoning_tokens) ON TABLE clockgrove.run_steps TO clockgrove_runtime;

GRANT UPDATE(model_calls) ON TABLE clockgrove.run_steps TO clockgrove_runtime;
