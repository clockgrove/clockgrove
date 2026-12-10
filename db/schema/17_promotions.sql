-- One durable identity per creator-confirmed promotion. Its immutable live decision owns the
-- exact operations, source hashes, conflicts and answers. Its ordinary receipt owns the events.
CREATE TABLE clockgrove.promotions (
  tenant_id text NOT NULL,
  promotion_id text NOT NULL CHECK (octet_length(promotion_id) BETWEEN 1 AND 1024),
  principal_id text NOT NULL,
  branch_timeline_id text NOT NULL,
  authority_decision_id text NOT NULL,
  command_id text NOT NULL,
  command_ids text[] NOT NULL CHECK (cardinality(command_ids)>0 AND command_ids[1]=command_id),
  PRIMARY KEY (tenant_id,promotion_id),
  UNIQUE (tenant_id,command_id),
  FOREIGN KEY (tenant_id,authority_decision_id) REFERENCES clockgrove.authority_decisions,
  FOREIGN KEY (tenant_id,command_id) REFERENCES clockgrove.command_receipts
);
ALTER TABLE clockgrove.promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.promotions FORCE ROW LEVEL SECURITY;
CREATE TRIGGER promotion_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON clockgrove.promotions
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE FUNCTION clockgrove.promotion_fields(node jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT jsonb_object_agg(v->>0,v->1) FROM jsonb_array_elements(node->1) v WHERE node->>0='record'
$$;
REVOKE ALL ON FUNCTION clockgrove.promotion_fields(jsonb) FROM PUBLIC;

CREATE FUNCTION clockgrove.check_transfer_promotion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE p jsonb := NEW.inputs->'promotion'; member text := NEW.inputs->>'worldMembershipId';
  space text; source jsonb; actual_heads jsonb; envelope jsonb; displayed jsonb; displayed_command jsonb;
  address jsonb; agreement jsonb; approved jsonb; submitted bytea; base jsonb; confirmed_heads jsonb; command_ids text[]; position integer; locked_partitions bigint; retained clockgrove.promotions; prior_revision text; prefix_receipt clockgrove.command_receipts; prefix_decision clockgrove.authority_decisions; live_partition text;
BEGIN
  SELECT r.routed_space_id,r.command_bytes INTO STRICT space,submitted FROM clockgrove.command_receipts r
    WHERE (r.tenant_id,r.command_id,r.status)=(NEW.tenant_id,NEW.command_id,'pending');
  IF NEW.command_id !~ '^trusted:promotion:[0-9a-f]{64}$' OR p IS NULL OR NEW.outcome<>'allow'
    OR NEW.inputs->>'principalId' IS DISTINCT FROM clockgrove.runtime_principal_id()
    OR NOT (NEW.inputs->'grants' ?& ARRAY['runtime:world-author','runtime:world-command'])
    OR NOT clockgrove.runtime_can_access(NEW.tenant_id,'public_scene')
    OR NOT clockgrove.lock_changeset_author(NEW.tenant_id,NEW.world_id,p->>'branchTimelineId',space,member)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships m WHERE
      (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.membership_id,m.principal_id)=
      (NEW.tenant_id,NEW.world_id,NEW.timeline_id,space,member,clockgrove.runtime_principal_id())
      AND 'runtime:world-command'=ANY(m.grants) AND m.revoked_at IS NULL AND m.banned_at IS NULL) THEN
    RAISE EXCEPTION 'current live transfer and author permission required' USING ERRCODE='42501';
  END IF;
  source := clockgrove.read_changeset_application(NEW.tenant_id,NEW.world_id,p->>'branchTimelineId',space,member,p->>'changesetId');
  IF source->>'changesetHash' IS DISTINCT FROM p->>'originalHash' OR source->>'parentTimelineId' IS DISTINCT FROM NEW.timeline_id
    OR source->>'manifestHash' IS DISTINCT FROM p->>'manifestHash' OR source->>'status' IS DISTINCT FROM 'ready' OR source->>'branchStatus' IS DISTINCT FROM 'ready'
    OR p->>'operationsHash' IS DISTINCT FROM 'sha256:' || encode(sha256(convert_to(p->>'confirmationDocument','UTF8')),'hex') THEN
    RAISE EXCEPTION 'original ready intent and confirmed operations required' USING ERRCODE='42501';
  END IF;
  -- Compare typed canonical nodes without converting a bigint to a JSON number. Each record
  -- is encoded as sorted pairs. A confirmed command cannot be replaced inside the journal.
  displayed := (p->>'confirmationDocument')::jsonb #> '{1,1}';
  address := clockgrove.promotion_fields(displayed->0);
  SELECT array_agg(clockgrove.promotion_fields(cmd)#>>'{commandId,1}' ORDER BY ord) INTO command_ids
    FROM jsonb_array_elements(displayed#>'{4,1}') WITH ORDINALITY AS operations(cmd,ord);
  IF p ? 'packUpgrade' THEN
    IF p->'packUpgrade' IS DISTINCT FROM (
      SELECT jsonb_build_object(
        'artifact',(SELECT jsonb_object_agg(key,value->1) FROM jsonb_each(clockgrove.promotion_fields(upgrade->'artifact'))),
        'priorInstallation',(SELECT jsonb_object_agg(key,value->1) FROM jsonb_each(clockgrove.promotion_fields(upgrade->'priorInstallation'))),
        'migrationIds',(SELECT jsonb_agg(value->1 ORDER BY ord) FROM jsonb_array_elements(upgrade#>'{migrationIds,1}') WITH ORDINALITY item(value,ord)))
      FROM (SELECT clockgrove.promotion_fields(displayed->5) upgrade) evidence)
      OR NOT EXISTS (SELECT FROM clockgrove_birth.pack_installations installation
        WHERE installation.tenant_id=NEW.tenant_id AND installation.world_id=NEW.world_id
        AND installation.content_hash=p#>>'{packUpgrade,priorInstallation,contentHash}'
        AND installation.pack_id=p#>>'{packUpgrade,priorInstallation,packId}'
        AND installation.pack_version=p#>>'{packUpgrade,priorInstallation,version}') THEN
      RAISE EXCEPTION 'confirmed current pack installation required' USING ERRCODE='42501';
    END IF;
  ELSIF jsonb_array_length(displayed)>5 THEN
    RAISE EXCEPTION 'confirmed pack upgrade evidence required' USING ERRCODE='42501';
  END IF;
  position := array_position(command_ids,NEW.command_id);
  displayed_command := clockgrove.promotion_fields(displayed#>'{4,1}'->(position-1));
  envelope := clockgrove.promotion_fields(convert_from(submitted,'UTF8')::jsonb->1);
  agreement := clockgrove.promotion_fields((p->>'answersDocument')::jsonb->1);
  approved := clockgrove.promotion_fields(agreement->'confirmation');
  base := clockgrove.promotion_fields(displayed->1);
  SELECT jsonb_agg(jsonb_build_object('partitionId',h#>>'{partitionId,1}','revision',h#>>'{revision,1}') ORDER BY ord)
    INTO confirmed_heads FROM jsonb_array_elements(base#>'{heads,1}') WITH ORDINALITY AS item(node,ord)
    CROSS JOIN LATERAL (SELECT clockgrove.promotion_fields(node) AS h) fields;
  IF position IS NULL OR cardinality(command_ids) = 0
    OR EXISTS (SELECT FROM unnest(command_ids) step(id) WHERE id IS NULL)
    OR (SELECT count(DISTINCT id) FROM unnest(command_ids) step(id)) <> cardinality(command_ids)
    OR cardinality(command_ids) IS DISTINCT FROM jsonb_array_length(source->'commands')
    OR (source->'commands'->(position-1)->>'opId') IS DISTINCT FROM coalesce(displayed_command#>>'{opId,1}',
      clockgrove.promotion_fields(displayed_command->'payload')#>>'{opId,1}')
    OR coalesce(source->'commands'->(position-1)->>'type','') NOT IN ('world.environment.seed','world.resource.seed','world.space.move','world.entity.create','world.entity.update','world.entity.remove','world.component.create','world.component.update','world.component.remove','world.relationship.create','world.relationship.update','world.relationship.remove','world.portal.create','world.portal.update','world.portal.remove','world.space.create','world.space.update','world.space.remove','world.rule.put','world.rule.remove','world.schedule.create','world.schedule.update','world.schedule.remove','world.policy-reference.create','world.policy-reference.update','world.policy-reference.remove','world.asset-binding.create','world.asset-binding.update','world.asset-binding.remove')
    OR displayed_command#>>'{type,1}' IS DISTINCT FROM source->'commands'->(position-1)->>'type'
    OR NOT EXISTS (SELECT FROM clockgrove.command_receipts receipt
        WHERE (receipt.tenant_id,receipt.command_id)=(NEW.tenant_id,source->'commands'->(position-1)->>'commandId')
          AND receipt.status='committed'
          AND clockgrove.promotion_fields(convert_from(receipt.command_bytes,'UTF8')::jsonb->1)->'payload'=displayed_command->'payload')
    OR jsonb_array_length(displayed#>'{3,1}') IS DISTINCT FROM jsonb_array_length(agreement#>'{answers,1}')
    OR EXISTS (SELECT FROM jsonb_array_elements(displayed#>'{3,1}') question,
      LATERAL (SELECT clockgrove.promotion_fields(question) q) fields WHERE
      (q#>'{choices,1}') @> '[["string","apply_proposed"]]' IS NOT TRUE OR
      NOT EXISTS (SELECT FROM jsonb_array_elements(agreement#>'{answers,1}') response,
        LATERAL (SELECT clockgrove.promotion_fields(response) a) answers
        WHERE q->'questionId'=a->'questionId' AND a#>>'{choice,1}'='apply_proposed'))
    OR (envelope#>>'{commandId,1}') IS DISTINCT FROM NEW.command_id OR (base#>>'{timelineId,1}') IS DISTINCT FROM NEW.timeline_id
    OR (displayed_command#>>'{commandId,1}') IS DISTINCT FROM NEW.command_id
    OR displayed_command->'payload' IS DISTINCT FROM envelope->'payload'
    OR displayed_command->'type' IS DISTINCT FROM envelope->'type'
    OR (address#>>'{principalId,1}') IS DISTINCT FROM clockgrove.runtime_principal_id()
    OR (address#>>'{tenantId,1}') IS DISTINCT FROM NEW.tenant_id OR (address#>>'{worldId,1}') IS DISTINCT FROM NEW.world_id
    OR (address#>>'{liveTimelineId,1}') IS DISTINCT FROM NEW.timeline_id
    OR (address#>>'{branchTimelineId,1}') IS DISTINCT FROM p->>'branchTimelineId'
    OR (address#>>'{originalHash,1}') IS DISTINCT FROM p->>'originalHash'
    OR (address#>>'{promotionId,1}') IS DISTINCT FROM p->>'id' OR (displayed#>>'{2,1}') IS DISTINCT FROM p->>'rebasedHash'
    OR (approved#>>'{decision,1}') IS DISTINCT FROM 'confirm' OR (approved#>>'{operationsHash,1}') IS DISTINCT FROM p->>'operationsHash' THEN
    RAISE EXCEPTION 'live command differs from confirmed promotion' USING ERRCODE='42501';
  END IF;
  -- Match begin_command's head order and the world command's subsequent readiness locks.
  PERFORM 1 FROM clockgrove.timeline_partitions h WHERE (h.tenant_id,h.world_id,h.timeline_id)=
    (NEW.tenant_id,NEW.world_id,NEW.timeline_id) ORDER BY h.tenant_id,h.timeline_id,h.partition_id FOR UPDATE;
  GET DIAGNOSTICS locked_partitions = ROW_COUNT;
  PERFORM 1 FROM clockgrove.worlds w JOIN clockgrove.timelines t USING (tenant_id,world_id)
    WHERE (w.tenant_id,w.world_id,t.timeline_id,t.kind,t.state)=
      (NEW.tenant_id,NEW.world_id,NEW.timeline_id,'live','active')
    FOR SHARE OF w FOR UPDATE OF t;
  IF NOT FOUND THEN RAISE EXCEPTION 'live promotion timeline required' USING ERRCODE='42501'; END IF;
  -- Held heads cannot disappear. The timeline now fences additions through the partition FK.
  -- A head admitted in between requires a new review, even if it has no state row yet.
  IF locked_partitions <> (SELECT count(*) FROM clockgrove.timeline_partitions h
    WHERE (h.tenant_id,h.world_id,h.timeline_id)=(NEW.tenant_id,NEW.world_id,NEW.timeline_id)) THEN
    RAISE EXCEPTION 'promotion live head moved' USING ERRCODE='CG060';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('partitionId',s.partition_id,'revision',s.revision::text)
    ORDER BY s.partition_id COLLATE "C") INTO actual_heads FROM clockgrove.partition_states s
    WHERE (s.tenant_id,s.world_id,s.timeline_id)=(NEW.tenant_id,NEW.world_id,NEW.timeline_id);
  SELECT partition_id INTO STRICT live_partition FROM clockgrove.timeline_partitions
    WHERE (tenant_id,world_id,timeline_id,space_id)=(NEW.tenant_id,NEW.world_id,NEW.timeline_id,space);
  IF position > 1 THEN
    SELECT * INTO retained FROM clockgrove.promotions pr WHERE
      (pr.tenant_id,pr.promotion_id)=(NEW.tenant_id,p->>'id')
      AND pr.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296;
    IF retained.command_ids IS DISTINCT FROM command_ids THEN
      RAISE EXCEPTION 'ordered promotion prefix required' USING ERRCODE='42501';
    END IF;
    SELECT h->>'revision' INTO prior_revision FROM jsonb_array_elements(confirmed_heads) h
      WHERE h->>'partitionId'=live_partition;
    FOR n IN 1..position-1 LOOP
      SELECT * INTO prefix_receipt FROM clockgrove.command_receipts r WHERE
        (r.tenant_id,r.command_id,r.status)=(NEW.tenant_id,command_ids[n],'committed')
        AND r.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296;
      SELECT * INTO prefix_decision FROM clockgrove.authority_decisions d WHERE
        (d.tenant_id,d.authority_decision_id)=(NEW.tenant_id,prefix_receipt.authority_decision_id);
      IF prefix_decision.inputs->'promotion' IS DISTINCT FROM p
        OR prefix_receipt.expected->>'partitionRevision' IS DISTINCT FROM prior_revision
        OR prefix_receipt.routed_space_id IS DISTINCT FROM space THEN
        RAISE EXCEPTION 'ordered promotion prefix required' USING ERRCODE='42501';
      END IF;
      prior_revision := prefix_receipt.result#>>'{value,revision}';
    END LOOP;
    SELECT jsonb_agg(CASE WHEN h->>'partitionId'=live_partition
      THEN jsonb_set(h,'{revision}',to_jsonb(prior_revision)) ELSE h END ORDER BY h->>'partitionId' COLLATE "C")
      INTO confirmed_heads FROM jsonb_array_elements(confirmed_heads) h;
  END IF;
  IF actual_heads IS DISTINCT FROM confirmed_heads THEN
    RAISE EXCEPTION 'promotion live head moved' USING ERRCODE='CG060';
  END IF;
  IF position = 1 THEN
  INSERT INTO clockgrove.promotions(tenant_id,promotion_id,principal_id,branch_timeline_id,authority_decision_id,command_id,command_ids)
    SELECT d.tenant_id,p->>'id',clockgrove.runtime_principal_id(),p->>'branchTimelineId',d.authority_decision_id,d.command_id,command_ids
      FROM clockgrove.authority_decisions d WHERE (d.tenant_id,d.authority_decision_id,d.command_id)=
        (NEW.tenant_id,NEW.authority_decision_id,NEW.command_id) AND d.outcome='allow'
        AND d.xmin::text::bigint=pg_current_xact_id()::text::bigint % 4294967296
    ON CONFLICT (tenant_id,promotion_id) DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'promotion ID already decided' USING ERRCODE='CG061'; END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.check_transfer_promotion() FROM PUBLIC;
CREATE TRIGGER confirm_transfer_promotion AFTER INSERT ON clockgrove.authority_decisions
  FOR EACH ROW WHEN (NEW.inputs ? 'promotion' OR NEW.command_id LIKE 'trusted:promotion:%')
  EXECUTE FUNCTION clockgrove.check_transfer_promotion();

-- Retrying uses the original decision and receipt, even after its branch archives. A former
-- author or another principal cannot obtain the retained receipt through this surface.
CREATE FUNCTION clockgrove.read_transfer_promotion(t text,w text,l text,s text,m text,p text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('promotionId',p,'status',r.status,'commandId',d.command_id,
    'authorityDecisionId',d.authority_decision_id,'canonicalEventIds',ARRAY(
      SELECT event_id FROM unnest(pr.command_ids) WITH ORDINALITY step(id,seq) JOIN clockgrove.command_receipts receipt
        ON (receipt.tenant_id,receipt.command_id)=(pr.tenant_id,id) CROSS JOIN LATERAL
        unnest(receipt.canonical_event_ids) WITH ORDINALITY events(event_id,n) ORDER BY seq,n),
    'receipts',(SELECT jsonb_agg(jsonb_build_object('commandId',id,'authorityDecisionId',receipt.authority_decision_id,
      'status',receipt.status,'canonicalEventIds',receipt.canonical_event_ids) ORDER BY seq)
      FROM unnest(pr.command_ids) WITH ORDINALITY step(id,seq) JOIN clockgrove.command_receipts receipt
        ON (receipt.tenant_id,receipt.command_id)=(pr.tenant_id,id)),
    'requestHash',d.inputs#>>'{promotion,requestHash}','operationsHash',d.inputs#>>'{promotion,operationsHash}')
    || CASE WHEN d.inputs#>'{promotion,packUpgrade}' IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('packUpgrade',d.inputs#>'{promotion,packUpgrade}') END
  FROM clockgrove.promotions pr JOIN clockgrove.authority_decisions d USING (tenant_id,authority_decision_id,command_id)
  JOIN clockgrove.command_receipts r
    ON (r.tenant_id,r.command_id,r.authority_decision_id)=(d.tenant_id,d.command_id,d.authority_decision_id)
  JOIN clockgrove.world_memberships a ON (a.tenant_id,a.world_id,a.timeline_id,a.space_id,a.membership_id,a.principal_id)=
    (t,w,l,s,m,clockgrove.runtime_principal_id())
  WHERE (d.tenant_id,d.world_id,d.timeline_id,r.routed_space_id)=(t,w,l,s)
    AND (pr.tenant_id,pr.promotion_id,pr.principal_id)=(t,p,a.principal_id)
    AND d.inputs->>'worldMembershipId'=m AND a.committed_at<=statement_timestamp() AND a.revoked_at IS NULL AND a.banned_at IS NULL
    AND NOT ('actor'=ANY(a.roles)) AND a.grants @> ARRAY['runtime:world-author','runtime:world-command']::text[]
    AND a.privacy_ceiling->'allowedCategories' ? 'public_scene' AND clockgrove.runtime_can_access(t,'public_scene')
$$;
REVOKE ALL ON FUNCTION clockgrove.read_transfer_promotion(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_transfer_promotion(text,text,text,text,text,text) TO clockgrove_runtime;

-- A caller cannot retain only a prefix: all ordinary receipts and their confirmed decisions
-- must finish in the transaction that registered the promotion.
CREATE FUNCTION clockgrove.complete_transfer_promotion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT FROM unnest(NEW.command_ids) step(id)
    LEFT JOIN clockgrove.command_receipts r ON (r.tenant_id,r.command_id)=(NEW.tenant_id,id)
    LEFT JOIN clockgrove.authority_decisions d ON (d.tenant_id,d.authority_decision_id)=(r.tenant_id,r.authority_decision_id)
    JOIN clockgrove.authority_decisions first ON (first.tenant_id,first.authority_decision_id)=(NEW.tenant_id,NEW.authority_decision_id)
    WHERE r.status IS DISTINCT FROM 'committed' OR d.inputs->'promotion' IS DISTINCT FROM first.inputs->'promotion'
      OR d.outcome IS DISTINCT FROM 'allow'
      OR d.xmin::text::bigint IS DISTINCT FROM pg_current_xact_id()::text::bigint % 4294967296
      OR r.xmin::text::bigint IS DISTINCT FROM pg_current_xact_id()::text::bigint % 4294967296) THEN
    RAISE EXCEPTION 'complete committed promotion required' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.complete_transfer_promotion() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER complete_transfer_promotion AFTER INSERT ON clockgrove.promotions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.complete_transfer_promotion();

-- Promotion carries references, never provider authority. The live author may record a denial
-- for this branch without acquiring the branch's installation or approval privileges.
CREATE FUNCTION clockgrove.deny_preview_promotion_credentials(w text,b text,s text,m text,operation text,refs jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE t text := clockgrove.runtime_tenant_id(); item jsonb; denied boolean := false; subject text;
BEGIN
  IF NOT clockgrove.lock_changeset_author(t,w,b,s,m) THEN
    RAISE EXCEPTION 'current promotion author required' USING ERRCODE='42501';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(refs) LOOP
    subject := item->>'subject';
    IF subject='effect-approval' AND NOT EXISTS (
      SELECT 1 FROM clockgrove.effect_approvals a WHERE
        (a.tenant_id,a.world_id,a.timeline_id,a.space_id,a.approval_id)=(t,w,b,s,item->>'id')
        AND a.decision='approved'
        AND NOT EXISTS (SELECT 1 FROM clockgrove.effect_approvals live
          JOIN clockgrove.fork_manifests f ON (f.tenant_id,f.world_id,f.branch_timeline_id)=(t,w,b)
          WHERE (live.tenant_id,live.world_id,live.timeline_id,live.space_id,live.approval_id)=
            (t,w,f.parent_timeline_id,s,a.approval_id) AND live.decision='approved' AND live.state='approved' AND live.expires_at>clock_timestamp()
            AND live.principal_id=clockgrove.runtime_principal_id())
    ) THEN CONTINUE; END IF;
    IF subject='installation-credential' THEN
      IF NOT coalesce((item->>'preview')::boolean,false) THEN
        SELECT c.installation_id INTO subject FROM clockgrove_mcp.credentials c
          WHERE (c.tenant_id,c.world_id,c.timeline_id)=(t,w,b)
            AND c.reference::text=item->>'reference' LIMIT 1;
        IF NOT FOUND THEN CONTINUE; END IF;
        item := jsonb_set(item,'{id}',to_jsonb(subject));
      END IF;
      PERFORM clockgrove.record_preview_installation_denial(w,b,s,item->>'id',operation);
    ELSIF subject IN ('model-provider-credential','effect-approval') THEN
      PERFORM clockgrove.record_inspector_access(w,b,s,NULL,'deny','preview_credential_denied',subject,NULL);
    ELSE CONTINUE;
    END IF;
    denied := true;
  END LOOP;
  RETURN denied;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.deny_preview_promotion_credentials(text,text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.deny_preview_promotion_credentials(text,text,text,text,text,jsonb) TO clockgrove_runtime;
