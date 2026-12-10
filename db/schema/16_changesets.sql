-- Retain SDK-validated catalog declarations alongside the artifact they describe.
ALTER TABLE clockgrove_birth.pack_artifacts ADD COLUMN authoring_declarations jsonb;
-- Find each branch rule's last authored revision at a committed transition.
CREATE INDEX events_authored_rule_idx ON clockgrove.events
  (tenant_id,world_id,timeline_id,(payload->>'ruleId'),journal_position DESC)
  WHERE event_type='rule.authored';

-- A validated plan is immutable. Progress is read from its ordinary journal receipts so a
-- process that dies after committing a command cannot lose that command's outcome.
CREATE TABLE clockgrove.changesets (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  branch_timeline_id text NOT NULL,
  changeset_id text NOT NULL CHECK (octet_length(changeset_id) BETWEEN 1 AND 1024),
  principal_id text NOT NULL,
  authority_decision_id text NOT NULL,
  parent_timeline_id text NOT NULL,
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  base_heads jsonb NOT NULL CHECK (jsonb_typeof(base_heads)='array'),
  canonical_bytes bytea NOT NULL CHECK (octet_length(canonical_bytes)>0),
  changeset_hash text GENERATED ALWAYS AS ('sha256:' || encode(sha256(canonical_bytes),'hex')) STORED,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id,branch_timeline_id,changeset_id),
  FOREIGN KEY (tenant_id,branch_timeline_id) REFERENCES clockgrove.fork_manifests ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,authority_decision_id) REFERENCES clockgrove.authority_decisions
);
CREATE TABLE clockgrove.changeset_applications (
  tenant_id text NOT NULL,
  branch_timeline_id text NOT NULL,
  changeset_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 256),
  op_id text NOT NULL,
  command_id text NOT NULL,
  command_type text NOT NULL,
  command_version integer NOT NULL CHECK (command_version=1),
  required_grant text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id,branch_timeline_id,changeset_id,ordinal),
  UNIQUE (tenant_id,branch_timeline_id,changeset_id,op_id),
  UNIQUE (tenant_id,command_id),
  FOREIGN KEY (tenant_id,branch_timeline_id,changeset_id) REFERENCES clockgrove.changesets ON DELETE CASCADE
);
ALTER TABLE clockgrove.changesets ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.changesets FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.changeset_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.changeset_applications FORCE ROW LEVEL SECURITY;

-- World authoring addresses the parent membership, including revocation, as branch archival does.
-- A physical command grant pinned at the fork does not grant authoring authority.
CREATE FUNCTION clockgrove.changeset_author(t text,w text,b text,s text,m text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.timelines branch JOIN clockgrove.world_memberships member
      ON (member.tenant_id,member.world_id,member.timeline_id)=(branch.tenant_id,branch.world_id,branch.parent_timeline_id)
    WHERE (branch.tenant_id,branch.world_id,branch.timeline_id)=(t,w,b) AND t=clockgrove.runtime_tenant_id()
      AND branch.kind='branch' AND branch.state='active' AND branch.retired_at IS NULL
      AND member.principal_id=clockgrove.runtime_principal_id() AND member.space_id=s AND member.membership_id=m
      AND member.committed_at<=statement_timestamp() AND member.revoked_at IS NULL AND member.banned_at IS NULL
      AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'
      AND NOT ('actor'=ANY(member.roles)) AND 'runtime:world-author'=ANY(member.grants)
      AND clockgrove.world_is_ready(t,w))
$$;
REVOKE ALL ON FUNCTION clockgrove.changeset_author(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.changeset_author(text,text,text,text,text) TO clockgrove_runtime;

-- Acquire both records before evaluating the grants again, so an archive or a membership
-- revocation which wins the lock is visible before the new write.
CREATE FUNCTION clockgrove.lock_changeset_author(t text,w text,b text,s text,m text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.changeset_author(t,w,b,s,m) THEN RETURN false; END IF;
  PERFORM 1 FROM clockgrove.timelines branch JOIN clockgrove.world_memberships member
    ON (member.tenant_id,member.world_id,member.timeline_id)=(branch.tenant_id,branch.world_id,branch.parent_timeline_id)
    WHERE (branch.tenant_id,branch.world_id,branch.timeline_id)=(t,w,b)
      AND member.principal_id=clockgrove.runtime_principal_id() AND member.space_id=s AND member.membership_id=m
    FOR UPDATE OF branch FOR SHARE OF member;
  RETURN FOUND AND clockgrove.changeset_author(t,w,b,s,m);
END
$$;
REVOKE ALL ON FUNCTION clockgrove.lock_changeset_author(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lock_changeset_author(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.register_changeset_application(t text,w text,b text,s text,m text,c text,
  decision_id text,parent_id text,cut_hash text,heads jsonb,canonical bytea,source_hash text,plan jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE actual_heads jsonb; existing clockgrove.changesets%ROWTYPE; granted jsonb; added integer;
BEGIN
  IF NOT clockgrove.lock_changeset_author(t,w,b,s,m) THEN
    RAISE EXCEPTION 'authoring permission required' USING ERRCODE='42501';
  END IF;
  IF plan IS NULL OR jsonb_typeof(plan)<>'array' OR jsonb_array_length(plan)>256 THEN
    RAISE EXCEPTION 'invalid ordered authoring plan' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(plan) p WHERE
      jsonb_typeof(p)<>'object' OR NOT (p ?& ARRAY['opId','commandId','type','version','grant','payloadHash'])
      OR nullif(p->>'opId','') IS NULL OR (p->>'commandId') !~ '^trusted:changeset:[0-9a-f]{64}$' OR p->>'commandId' IS NULL OR nullif(p->>'type','') IS NULL
      OR p->>'payloadHash' IS NULL OR p->>'payloadHash' !~ '^[0-9a-f]{64}$'
      OR nullif(p->>'grant','') IS NULL OR p->'version' IS DISTINCT FROM '1'::jsonb) THEN
    RAISE EXCEPTION 'invalid operation in authoring plan' USING ERRCODE='22023';
  END IF;
  SELECT coalesce(jsonb_agg(grant_name ORDER BY grant_name COLLATE "C"),'[]'::jsonb) INTO granted
    FROM (SELECT DISTINCT p->>'grant' AS grant_name FROM jsonb_array_elements(plan) p) g;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.authority_decisions d
    WHERE d.tenant_id=t AND d.world_id=w AND d.timeline_id=b AND d.authority_decision_id=decision_id
      AND d.outcome='allow' AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
      AND d.inputs->>'worldMembershipId'=m AND d.inputs->'grants' ? 'runtime:world-author'
      AND d.inputs->'changeset'=jsonb_build_object('id',c,'hash',source_hash,'manifestHash',cut_hash,'grants',granted,'commands',plan)
      AND d.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296) THEN
    RAISE EXCEPTION 'current authoring decision required' USING ERRCODE='42501';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('partitionId',h->>'partitionId','revision',h->>'stateRevision') ORDER BY ord)
    INTO actual_heads FROM clockgrove.fork_manifests f
    CROSS JOIN LATERAL jsonb_array_elements(f.manifest->'partitionHeads') WITH ORDINALITY AS item(h,ord)
    WHERE (f.tenant_id,f.world_id,f.branch_timeline_id,f.parent_timeline_id,f.manifest_hash)=(t,w,b,parent_id,cut_hash);
  IF actual_heads IS NULL OR actual_heads IS DISTINCT FROM heads THEN RETURN 'base_mismatch'; END IF;
  IF source_hash IS DISTINCT FROM 'sha256:' || encode(sha256(canonical),'hex') THEN
    RAISE EXCEPTION 'changeset hash mismatch' USING ERRCODE='22023';
  END IF;
  INSERT INTO clockgrove.changesets(tenant_id,world_id,branch_timeline_id,changeset_id,principal_id,
      authority_decision_id,parent_timeline_id,manifest_hash,base_heads,canonical_bytes)
    VALUES(t,w,b,c,clockgrove.runtime_principal_id(),decision_id,parent_id,cut_hash,heads,canonical)
    ON CONFLICT (tenant_id,branch_timeline_id,changeset_id) DO NOTHING;
  GET DIAGNOSTICS added=ROW_COUNT;
  IF added=0 THEN
    SELECT * INTO STRICT existing FROM clockgrove.changesets cs
      WHERE (cs.tenant_id,cs.branch_timeline_id,cs.changeset_id)=(t,b,c);
    IF existing.principal_id<>clockgrove.runtime_principal_id() THEN
      RAISE EXCEPTION 'changeset belongs to another author' USING ERRCODE='42501';
    END IF;
    IF existing.canonical_bytes<>canonical OR existing.manifest_hash<>cut_hash THEN RETURN 'idempotency_conflict'; END IF;
    RETURN 'existing';
  END IF;
  INSERT INTO clockgrove.changeset_applications
    SELECT t,b,c,ord,p->>'opId',p->>'commandId',p->>'type',1,p->>'grant',p->>'payloadHash'
    FROM jsonb_array_elements(plan) WITH ORDINALITY AS item(p,ord);
  RETURN 'registered';
END
$$;
REVOKE ALL ON FUNCTION clockgrove.register_changeset_application(text,text,text,text,text,text,text,text,text,jsonb,bytea,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.register_changeset_application(text,text,text,text,text,text,text,text,text,jsonb,bytea,text,jsonb) TO clockgrove_runtime;

-- Reveal only branch-level readiness to its current author, physical member or world runtime.
-- The ordinary journal holds the timeline lock before checking a new advance. Admission and
-- each authoring step lock the same timeline, so no pending application can race that advance.
CREATE FUNCTION clockgrove.branch_changeset_readiness(t text,w text,b text,s text,m text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE (tl.tenant_id,tl.world_id,tl.timeline_id)=(t,w,b)
      AND t=clockgrove.runtime_tenant_id() AND tl.kind='branch' AND tl.state='active' AND tl.retired_at IS NULL
      AND (clockgrove.changeset_author(t,w,b,s,m)
        OR clockgrove.physical_branch_member(t,w,b,s,clockgrove.runtime_principal_id())->'categories' ? 'public_scene'
        OR EXISTS (SELECT 1 FROM clockgrove.tenant_principals owner WHERE (owner.tenant_id,owner.system_world_id,owner.principal_id)=(t,w,clockgrove.runtime_principal_id())))
  ) THEN (SELECT CASE WHEN bool_or(r.status IN ('rejected','failed')) THEN 'apply_failed'
      WHEN bool_or(r.status IS DISTINCT FROM 'committed') THEN 'applying' ELSE 'ready' END
    FROM clockgrove.changeset_applications a
    LEFT JOIN clockgrove.command_receipts r ON r.tenant_id=a.tenant_id AND r.command_id=a.command_id
      AND r.target_address->>'worldId'=w AND r.target_address->>'timelineId'=b
    WHERE a.tenant_id=t AND a.branch_timeline_id=b)
  END
$$;
REVOKE ALL ON FUNCTION clockgrove.branch_changeset_readiness(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.branch_changeset_readiness(text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.read_changeset_application(t text,w text,b text,s text,m text,c text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('changesetId',c,'changesetHash',cs.changeset_hash,'branchTimelineId',b,
    'canonical',convert_from(cs.canonical_bytes,'UTF8'),'manifestHash',cs.manifest_hash,'parentTimelineId',cs.parent_timeline_id,'baseHeads',cs.base_heads,
    'commandPermission',EXISTS (SELECT 1 FROM clockgrove.world_memberships member
      WHERE (member.tenant_id,member.world_id,member.timeline_id,member.space_id,member.membership_id,member.principal_id)
        =(t,w,cs.parent_timeline_id,s,m,clockgrove.runtime_principal_id())
        AND member.committed_at<=statement_timestamp() AND member.revoked_at IS NULL AND member.banned_at IS NULL
        AND 'runtime:world-command'=ANY(member.grants)),
    'branchStatus',clockgrove.branch_changeset_readiness(t,w,b,s,m),
    'status',CASE WHEN bool_or(r.status IN ('rejected','failed')) THEN 'apply_failed'
                  WHEN count(a.ordinal)=0 OR bool_and(r.status IS NOT DISTINCT FROM 'committed') THEN 'ready' ELSE 'applying' END,
    'commands',coalesce(jsonb_agg(jsonb_build_object('opId',a.op_id,'commandId',a.command_id,'type',a.command_type,
      'version',a.command_version,'grant',a.required_grant,'payloadHash',a.payload_hash,'receipt',CASE WHEN r.command_id IS NOT NULL THEN
      jsonb_build_object('status',r.status,'result',r.result,'canonicalEventIds',r.canonical_event_ids,
        'authorityDecisionId',r.authority_decision_id,'requestHash',r.request_hash) END) ORDER BY a.ordinal) FILTER (WHERE a.ordinal IS NOT NULL),'[]'::jsonb))
  FROM clockgrove.changesets cs LEFT JOIN clockgrove.changeset_applications a USING (tenant_id,branch_timeline_id,changeset_id)
  LEFT JOIN clockgrove.command_receipts r ON r.tenant_id=t AND r.command_id=a.command_id
      AND r.target_address->>'worldId'=w AND r.target_address->>'timelineId'=b
  WHERE (cs.tenant_id,cs.world_id,cs.branch_timeline_id,cs.changeset_id)=(t,w,b,c)
    AND cs.principal_id=clockgrove.runtime_principal_id() AND clockgrove.changeset_author(t,w,b,s,m)
  GROUP BY cs.tenant_id,cs.branch_timeline_id,cs.changeset_id
$$;
REVOKE ALL ON FUNCTION clockgrove.read_changeset_application(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_changeset_application(text,text,text,text,text,text) TO clockgrove_runtime;

-- The internal journal dispatcher must commit in this transaction. Concurrent authoring commands
-- on this branch then observe the preceding receipt before another command can enter the kernel.
CREATE FUNCTION clockgrove.authorize_changeset_step(t text,w text,b text,s text,m text,c text,
    cmd text,command_type text,command_version integer,payload_hash text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE position integer;
BEGIN
  IF NOT clockgrove.lock_changeset_author(t,w,b,s,m) THEN RETURN false; END IF;
  SELECT a.ordinal INTO position FROM clockgrove.changesets cs JOIN clockgrove.changeset_applications a
    USING (tenant_id,branch_timeline_id,changeset_id)
    WHERE (cs.tenant_id,cs.world_id,cs.branch_timeline_id,cs.changeset_id)=(t,w,b,c)
      AND cs.principal_id=clockgrove.runtime_principal_id()
      AND (a.command_id,a.command_type,a.command_version,a.payload_hash)=
        (cmd,authorize_changeset_step.command_type,authorize_changeset_step.command_version,authorize_changeset_step.payload_hash);
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM clockgrove.changeset_applications a
    LEFT JOIN clockgrove.command_receipts r ON r.tenant_id=a.tenant_id AND r.command_id=a.command_id
      AND r.target_address->>'worldId'=w AND r.target_address->>'timelineId'=b
    WHERE a.tenant_id=t AND a.branch_timeline_id=b AND
      ((a.changeset_id=c AND a.ordinal<position AND r.status IS DISTINCT FROM 'committed')
        OR (a.command_id<>cmd AND r.status IN ('rejected','failed'))));
END
$$;
REVOKE ALL ON FUNCTION clockgrove.authorize_changeset_step(text,text,text,text,text,text,text,text,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.authorize_changeset_step(text,text,text,text,text,text,text,text,integer,text) TO clockgrove_runtime;

-- Both sibling records use the same still-authorized live member. The row lock
-- serializes publication and revocation; it does not hold a live partition head.
CREATE FUNCTION clockgrove.lock_preview_pair_author(t text,w text,tl text,s text,m text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'private_cognition') THEN RETURN false; END IF;
  PERFORM 1 FROM clockgrove.world_memberships member
    JOIN clockgrove.timelines parent USING(tenant_id,world_id,timeline_id)
    WHERE (member.tenant_id,member.world_id,member.timeline_id,member.space_id,member.membership_id,
           member.principal_id)=(t,w,tl,s,m,clockgrove.runtime_principal_id())
      AND member.committed_at<=statement_timestamp() AND member.revoked_at IS NULL AND member.banned_at IS NULL
      AND NOT ('actor'=ANY(member.roles)) AND 'runtime:world-author'=ANY(member.grants)
      AND member.privacy_ceiling->'allowedCategories' ? 'private_cognition'
      AND parent.kind='live' AND parent.state='active' AND parent.retired_at IS NULL
      AND clockgrove.world_is_ready(t,w) FOR SHARE OF member;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.lock_preview_pair_author(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lock_preview_pair_author(text,text,text,text,text) TO clockgrove_runtime;

-- A creator compares its own two forks. Physical audience alone carries no private grant:
-- private reads also need the fork author's original decision and the same current parent member.
CREATE FUNCTION clockgrove.preview_comparison_access(t text,w text,parent text,s text,m text,b text)
RETURNS TABLE(private_evidence boolean, without_changeset boolean, public_evidence boolean, operator_evidence boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.runtime_can_access(t,'private_cognition')
      AND live.privacy_ceiling->'allowedCategories' ? 'private_cognition'
      AND decision.inputs->'privacyCeiling'->'allowedCategories' ? 'private_cognition',
    NOT EXISTS (SELECT 1 FROM clockgrove.changesets c
      WHERE (c.tenant_id,c.world_id,c.branch_timeline_id)=(t,w,b)),
    clockgrove.runtime_can_access(t,'public_scene') AND live.privacy_ceiling->'allowedCategories' ? 'public_scene'
      AND decision.inputs->'privacyCeiling'->'allowedCategories' ? 'public_scene',
    clockgrove.runtime_can_access(t,'operator_evidence') AND live.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
      AND decision.inputs->'privacyCeiling'->'allowedCategories' ? 'operator_evidence'
  FROM clockgrove.fork_manifests cut
  JOIN clockgrove.authority_decisions decision
    ON (decision.tenant_id,decision.world_id,decision.timeline_id,decision.command_id,decision.authority_decision_id)=
      (t,w,parent,cut.command_id,cut.authority_decision_id)
  JOIN clockgrove.world_memberships live
    ON (live.tenant_id,live.world_id,live.timeline_id,live.space_id,live.membership_id,live.principal_id)=
      (t,w,parent,s,m,clockgrove.runtime_principal_id())
  WHERE (cut.tenant_id,cut.world_id,cut.parent_timeline_id,cut.branch_timeline_id)=(t,w,parent,b)
    AND cut.principal_id=live.principal_id AND decision.outcome='allow'
    AND decision.inputs->>'principalId'=live.principal_id AND decision.inputs->>'worldMembershipId'=m
    AND clockgrove.changeset_author(t,w,b,s,m)
    AND (clockgrove.physical_branch_member(t,w,b,s,live.principal_id)->'grants') ? 'runtime:world-inspect'
$$;
REVOKE ALL ON FUNCTION clockgrove.preview_comparison_access(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.preview_comparison_access(text,text,text,text,text,text) TO clockgrove_runtime;

-- The original normalized document is private to its creator and both authorized siblings.
CREATE FUNCTION clockgrove.preview_comparison_intent(t text,w text,parent text,s text,m text,b text,control text,c text)
RETURNS TABLE(canonical_bytes bytea, changeset_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT cs.canonical_bytes,cs.changeset_hash FROM clockgrove.changesets cs
  CROSS JOIN clockgrove.preview_comparison_access(t,w,parent,s,m,b) p
  CROSS JOIN clockgrove.preview_comparison_access(t,w,parent,s,m,control) k
  WHERE (cs.tenant_id,cs.world_id,cs.parent_timeline_id,cs.branch_timeline_id,cs.changeset_id,cs.principal_id)
    =(t,w,parent,b,c,clockgrove.runtime_principal_id())
    AND p.private_evidence AND p.public_evidence AND k.private_evidence AND k.public_evidence AND k.without_changeset
    AND clockgrove.branch_changeset_readiness(t,w,b,s,m)='ready'
$$;
REVOKE ALL ON FUNCTION clockgrove.preview_comparison_intent(text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.preview_comparison_intent(text,text,text,text,text,text,text,text) TO clockgrove_runtime;
