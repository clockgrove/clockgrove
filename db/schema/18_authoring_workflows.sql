CREATE FUNCTION clockgrove.authoring_author(t text,w text,tl text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
 SELECT clockgrove.has_runtime_context(t) AND EXISTS(
 SELECT FROM clockgrove.world_memberships m WHERE
 (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,clockgrove.runtime_principal_id())
 AND m.revoked_at IS NULL AND m.banned_at IS NULL AND 'runtime:world-author'=ANY(m.grants))
$$;
REVOKE ALL ON FUNCTION clockgrove.authoring_author(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.authoring_author(text,text,text) TO clockgrove_runtime;
-- Authoring workflow execution belongs to the world's existing workflow principal.
CREATE TABLE clockgrove.authoring_workflows (
 tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL,
 run_id text NOT NULL, request jsonb NOT NULL, snapshot jsonb NOT NULL,
 request_encoding text CHECK(request_encoding='canonical-node'),
 branch_timeline_id text, terminal boolean NOT NULL DEFAULT false,
 PRIMARY KEY (tenant_id,run_id),
 FOREIGN KEY (tenant_id,world_id,branch_timeline_id) REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id),
 FOREIGN KEY (tenant_id,world_id,timeline_id) REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id)
);
CREATE UNIQUE INDEX authoring_active_branch ON clockgrove.authoring_workflows(tenant_id,branch_timeline_id)
 WHERE NOT terminal AND branch_timeline_id IS NOT NULL;
CREATE TABLE clockgrove.authoring_workflow_transitions (
 tenant_id text NOT NULL, run_id text NOT NULL, revision bigint NOT NULL CHECK(revision>0),
 step_id text NOT NULL, event jsonb NOT NULL, snapshot jsonb NOT NULL,
 PRIMARY KEY(tenant_id,run_id,revision), UNIQUE(tenant_id,run_id,step_id),
 FOREIGN KEY(tenant_id,run_id) REFERENCES clockgrove.authoring_workflows(tenant_id,run_id)
);
CREATE TABLE clockgrove.authoring_workflow_events (
 tenant_id text NOT NULL, run_id text NOT NULL, event_id text NOT NULL,
 principal_id text NOT NULL, authority_decision_id text NOT NULL, event jsonb NOT NULL,
 payload jsonb CHECK (payload IS NULL OR jsonb_typeof(payload)='object'),
 PRIMARY KEY(tenant_id,run_id,event_id),
 FOREIGN KEY(tenant_id,run_id) REFERENCES clockgrove.authoring_workflows(tenant_id,run_id),
 FOREIGN KEY(tenant_id,authority_decision_id) REFERENCES clockgrove.authority_decisions(tenant_id,authority_decision_id)
);
CREATE UNIQUE INDEX authoring_one_event_per_wait ON clockgrove.authoring_workflow_events(tenant_id,run_id,(event->>'type'));
ALTER TABLE clockgrove.authoring_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.authoring_workflows FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.authoring_workflow_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.authoring_workflow_transitions FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.authoring_workflow_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.authoring_workflow_events FORCE ROW LEVEL SECURITY;
CREATE POLICY authoring_read ON clockgrove.authoring_workflows FOR SELECT USING(
 clockgrove.has_runtime_context(tenant_id) AND
 (clockgrove.runtime_principal_id()='system:world:'||world_id OR clockgrove.authoring_author(tenant_id,world_id,timeline_id)));
CREATE POLICY authoring_insert ON clockgrove.authoring_workflows FOR INSERT WITH CHECK(
 clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY authoring_update ON clockgrove.authoring_workflows FOR UPDATE USING(
 clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_principal_id()='system:world:'||world_id);
CREATE POLICY authoring_transition_read ON clockgrove.authoring_workflow_transitions FOR SELECT USING(EXISTS(SELECT FROM clockgrove.authoring_workflows w WHERE (w.tenant_id,w.run_id)=(authoring_workflow_transitions.tenant_id,authoring_workflow_transitions.run_id)));
CREATE POLICY authoring_transition_insert ON clockgrove.authoring_workflow_transitions FOR INSERT WITH CHECK(
 EXISTS(SELECT FROM clockgrove.authoring_workflows w WHERE (w.tenant_id,w.run_id)=(authoring_workflow_transitions.tenant_id,authoring_workflow_transitions.run_id)
 AND clockgrove.runtime_principal_id()='system:world:'||w.world_id));
CREATE POLICY authoring_event_read ON clockgrove.authoring_workflow_events FOR SELECT USING(EXISTS(SELECT FROM clockgrove.authoring_workflows w WHERE (w.tenant_id,w.run_id)=(authoring_workflow_events.tenant_id,authoring_workflow_events.run_id)));
CREATE POLICY authoring_event_insert ON clockgrove.authoring_workflow_events FOR INSERT WITH CHECK(
 principal_id=clockgrove.runtime_principal_id() AND event->>'type' IN ('answers','review','confirmation','cancel')
 AND event->>'decisionId'=authority_decision_id AND EXISTS(
 SELECT FROM clockgrove.authoring_workflows w JOIN clockgrove.authority_decisions d ON d.tenant_id=w.tenant_id
 WHERE (w.tenant_id,w.run_id,d.authority_decision_id)=(authoring_workflow_events.tenant_id,authoring_workflow_events.run_id,authoring_workflow_events.authority_decision_id)
 AND d.world_id=w.world_id AND d.timeline_id=w.timeline_id AND d.outcome='allow'
 AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
 AND d.inputs->'grants' ? 'runtime:world-author'
 AND d.action_id='authoring:'||w.run_id||':'||authoring_workflow_events.event_id
 AND ((event->>'type'='cancel' AND NOT w.terminal AND NOT event ? 'promotion') OR w.snapshot->>'state'=CASE event->>'type' WHEN 'answers' THEN 'clarification_wait' WHEN 'review' THEN 'review_wait' WHEN 'confirmation' THEN 'promotion_wait' END)
 AND d.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296
 AND clockgrove.authoring_author(w.tenant_id,w.world_id,w.timeline_id)));
CREATE TRIGGER authoring_transition_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.authoring_workflow_transitions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
CREATE TRIGGER authoring_event_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.authoring_workflow_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();
GRANT SELECT,INSERT,UPDATE ON clockgrove.authoring_workflows TO clockgrove_runtime;
GRANT SELECT,INSERT ON clockgrove.authoring_workflow_transitions,clockgrove.authoring_workflow_events TO clockgrove_runtime;
CREATE FUNCTION clockgrove.guard_authoring_workflow() RETURNS trigger
 LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE before_state text:=OLD.snapshot->>'state'; after_state text:=NEW.snapshot->>'state';
BEGIN
 IF (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.run_id,NEW.request,NEW.request_encoding)
 IS DISTINCT FROM (OLD.tenant_id,OLD.world_id,OLD.timeline_id,OLD.run_id,OLD.request,OLD.request_encoding)
 OR OLD.terminal OR (NEW.snapshot->>'revision')::bigint<>(OLD.snapshot->>'revision')::bigint+1
 OR (NEW.snapshot->>'enteredAt')::bigint<(OLD.snapshot->>'enteredAt')::bigint
 OR NEW.terminal IS DISTINCT FROM (after_state IN ('completed','cancelled','rejected','failed','expired','conflicted'))
 OR NEW.branch_timeline_id IS DISTINCT FROM NEW.snapshot->'evidence'->>'branchTimelineId'
 OR NOT (
 (after_state IN ('cancelled','failed') AND before_state<>'promoting')
 OR (after_state='expired' AND before_state IN ('clarification_wait','review_wait','promotion_wait')
     AND (NEW.snapshot->>'enteredAt')::bigint >= (OLD.snapshot->>'waitExpiresAt')::bigint)
 OR (before_state='requested' AND after_state='compiling')
 OR (before_state='compiling' AND after_state IN ('clarification_wait','validating','rejected'))
 OR (before_state='clarification_wait' AND after_state='validating')
 OR (before_state='validating' AND after_state IN ('preview_creating','rejected'))
 OR (before_state='preview_creating' AND after_state='preview_applying')
 OR (before_state='preview_applying' AND after_state='preview_ready')
 OR (before_state='preview_ready' AND after_state='review_wait')
 OR (before_state='review_wait' AND after_state IN ('rebasing','rejected'))
 OR (before_state='rebasing' AND after_state IN ('promotion_wait','conflicted'))
 OR (before_state='promotion_wait' AND after_state='promoting')
 OR (before_state='promoting' AND after_state IN ('completed','failed','cancelled'))
 ) THEN RAISE EXCEPTION 'invalid authoring workflow update' USING ERRCODE='CG006'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER authoring_workflow_guard BEFORE UPDATE ON clockgrove.authoring_workflows
 FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_authoring_workflow();
CREATE FUNCTION clockgrove.lock_authoring_event(t text,r text) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE w clockgrove.authoring_workflows;
BEGIN
 SELECT * INTO w FROM clockgrove.authoring_workflows WHERE tenant_id=t AND run_id=r AND clockgrove.authoring_author(t,world_id,timeline_id) FOR UPDATE;
 RETURN FOUND AND clockgrove.authoring_author(t,w.world_id,w.timeline_id);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.lock_authoring_event(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lock_authoring_event(text,text) TO clockgrove_runtime;

-- Recovery reads committed canonical evidence as the existing workflow principal, even
-- after the human author loses membership. A caller cannot supply a world or author.
CREATE FUNCTION clockgrove.authoring_owned_workflow(t text,r text)
RETURNS clockgrove.authoring_workflows LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE w clockgrove.authoring_workflows;
BEGIN
 SELECT * INTO w FROM clockgrove.authoring_workflows WHERE tenant_id=t AND run_id=r;
 IF NOT FOUND OR NOT clockgrove.has_runtime_context(t)
   OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:'||w.world_id THEN
   RAISE EXCEPTION 'workflow principal required' USING ERRCODE='42501';
 END IF;
 RETURN w;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.authoring_owned_workflow(text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.recover_authoring_fork(t text,r text,step text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE w clockgrove.authoring_workflows := clockgrove.authoring_owned_workflow(t,r);
 author text; f clockgrove.fork_manifests;
BEGIN
 author := CASE WHEN w.request_encoding='canonical-node'
   THEN clockgrove.promotion_fields(w.request)#>>'{authorPrincipalId,1}'
   ELSE w.request->>'authorPrincipalId' END;
 IF author IS NULL OR step IS NULL OR NOT (
   (w.snapshot->>'state'='preview_creating' AND step=r||':'||(w.snapshot->>'revision')||':preview_creating')
   OR EXISTS(SELECT FROM clockgrove.authoring_workflow_transitions tr
     WHERE tr.tenant_id=t AND tr.run_id=r AND tr.step_id=step AND tr.event->>'type'='preview_created')
 ) THEN RAISE EXCEPTION 'workflow fork step required' USING ERRCODE='42501'; END IF;
 SELECT * INTO f FROM clockgrove.fork_manifests WHERE tenant_id=t AND fork_request_id=step;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF (f.world_id,f.parent_timeline_id,f.principal_id) IS DISTINCT FROM (w.world_id,w.timeline_id,author)
   OR (w.branch_timeline_id IS NOT NULL AND f.branch_timeline_id IS DISTINCT FROM w.branch_timeline_id) THEN
   RAISE EXCEPTION 'workflow fork evidence mismatch' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object('branchTimelineId',f.branch_timeline_id,'manifestHash',f.manifest_hash);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.recover_authoring_fork(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.recover_authoring_fork(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.reconcile_authoring_promotion(t text,r text,step text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE w clockgrove.authoring_workflows := clockgrove.authoring_owned_workflow(t,r);
 author text; p clockgrove.promotions;
BEGIN
 author := CASE WHEN w.request_encoding='canonical-node'
   THEN clockgrove.promotion_fields(w.request)#>>'{authorPrincipalId,1}'
   ELSE w.request->>'authorPrincipalId' END;
 IF author IS NULL OR w.snapshot->>'state' IS DISTINCT FROM 'promoting'
   OR step IS DISTINCT FROM r||':'||(w.snapshot->>'revision')||':promoting' THEN
   RAISE EXCEPTION 'workflow promotion step required' USING ERRCODE='42501';
 END IF;
 SELECT * INTO p FROM clockgrove.promotions WHERE tenant_id=t AND promotion_id=step;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','untouched'); END IF;
 IF p.principal_id IS DISTINCT FROM author OR p.branch_timeline_id IS DISTINCT FROM w.branch_timeline_id
   OR NOT EXISTS(SELECT FROM clockgrove.authority_decisions d WHERE
     (d.tenant_id,d.authority_decision_id,d.world_id,d.timeline_id)=
     (t,p.authority_decision_id,w.world_id,w.timeline_id))
   OR EXISTS(SELECT FROM unnest(p.command_ids) command(id)
     LEFT JOIN clockgrove.command_receipts receipt ON receipt.tenant_id=t AND receipt.command_id=id
     WHERE receipt.status IS DISTINCT FROM 'committed') THEN
   RAISE EXCEPTION 'workflow promotion evidence mismatch' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object('status','committed','receipts',to_jsonb(p.command_ids));
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.reconcile_authoring_promotion(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reconcile_authoring_promotion(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.archive_authoring_branch(t text,r text,b text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE w clockgrove.authoring_workflows := clockgrove.authoring_owned_workflow(t,r);
 step text; recovered jsonb;
BEGIN
 SELECT tr.step_id INTO step FROM clockgrove.authoring_workflow_transitions tr
 WHERE tr.tenant_id=t AND tr.run_id=r AND tr.event->>'type'='preview_created' ORDER BY tr.revision LIMIT 1;
 IF step IS NULL AND w.snapshot->>'state'='preview_creating' THEN
   step := r||':'||(w.snapshot->>'revision')||':preview_creating';
 END IF;
 recovered := clockgrove.recover_authoring_fork(t,r,step);
 IF recovered->>'branchTimelineId' IS DISTINCT FROM b THEN
   RAISE EXCEPTION 'workflow branch required' USING ERRCODE='42501';
 END IF;
 UPDATE clockgrove.timelines branch SET state='archived'
 WHERE (branch.tenant_id,branch.world_id,branch.parent_timeline_id,branch.timeline_id)=
   (t,w.world_id,w.timeline_id,b) AND branch.kind='branch' AND branch.retired_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'workflow branch unavailable' USING ERRCODE='42501'; END IF;
 RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.archive_authoring_branch(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.archive_authoring_branch(text,text,text) TO clockgrove_runtime;
