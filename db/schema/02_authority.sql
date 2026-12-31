-- Management identity, authority decisions and operator audit.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA clockgrove_management;

CREATE FUNCTION clockgrove.inspector_allowance_spent(tenant text, principal text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- Subscriptions repeat their check every 15 seconds. They spend an allowance of their own, 3,000 an
  -- hour (twelve followed kinds), so what an owner follows never stops the owner's own reading.
  SELECT (SELECT count(*) FROM (
            SELECT 1 FROM clockgrove.inspector_accesses AS recent
             WHERE recent.tenant_id = tenant AND recent.principal_id = principal
               AND recent.event_check = asked.event_check
               AND recent.accessed_at > statement_timestamp() - interval '1 hour'
             LIMIT asked.allowance
          ) AS window_rows) >= asked.allowance
    FROM (SELECT checking AS event_check, CASE WHEN checking THEN 3000 ELSE 300 END AS allowance
            FROM (SELECT coalesce(current_setting('app.inspector_event_check', true) = 'on', false) AS checking) AS setting
         ) AS asked;
$$;

CREATE FUNCTION clockgrove.inspector_access_admitted() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT NOT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
      OR NOT clockgrove.inspector_allowance_spent(clockgrove.runtime_tenant_id(), clockgrove.runtime_principal_id());
$$;

CREATE FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM clockgrove.record_inspector_access(
    access_world_id, access_timeline_id, access_space_id, access_command_id, access_decision,
    access_reason_code, 'causal-chain'
  );
END;
$$;

CREATE FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  -- Operator convenience overloads keep their admission bound; the full audit writer also
  -- serves public traversal, whose scope follows observation and whose HTTP body is bounded.
  IF clockgrove.inspector_access_admitted() AND (
    octet_length(access_world_id) > 1024 OR octet_length(access_timeline_id) > 1024
    OR octet_length(access_space_id) > 1024
  ) THEN
    RAISE EXCEPTION 'operator inspector scope length out of range' USING ERRCODE = '23514';
  END IF;
  PERFORM clockgrove.record_inspector_access(
    access_world_id, access_timeline_id, access_space_id, access_command_id, access_decision,
    access_reason_code, access_subject, NULL
  );
END;
$$;

CREATE FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text, access_entry_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
BEGIN
  IF tenant IS NULL OR principal IS NULL THEN
    RAISE EXCEPTION 'inspector access requires installed authority' USING ERRCODE = '42501';
  END IF;
  IF access_decision IS DISTINCT FROM 'deny' AND NOT clockgrove.has_runtime_context(tenant) THEN
    RAISE EXCEPTION 'only a tenant member can be allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.tenants WHERE tenant_id = tenant) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(tenant || ':' || principal));
  IF clockgrove.inspector_allowance_spent(tenant, principal) THEN
    IF access_decision IS DISTINCT FROM 'deny' THEN
      RAISE EXCEPTION 'inspector access rate limit reached' USING ERRCODE = 'CG013';
    END IF;
    -- Rerun denials remain auditable even when inspection is rate limited.
    IF access_subject IS DISTINCT FROM 'agent-runs' OR access_entry_id IS DISTINCT FROM 'rerun' THEN
      RETURN;
    END IF;
  END IF;
  INSERT INTO clockgrove.inspector_accesses (
    tenant_id, principal_id, world_id, timeline_id, space_id, command_id, decision, reason_code,
    subject, entry_id, event_check
  ) VALUES (
    tenant, principal, access_world_id, access_timeline_id, access_space_id, access_command_id,
    access_decision, access_reason_code, access_subject, access_entry_id,
    coalesce(current_setting('app.inspector_event_check', true) = 'on', false)
  );
END;
$$;

CREATE FUNCTION clockgrove.record_runtime_operator_action(action_world_id text, action_timeline_id text, action_space_id text, action_name text, action_message_id text, action_decision text, action_reason_code text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
BEGIN
  IF tenant IS NULL OR principal IS NULL THEN
    RAISE EXCEPTION 'operator action requires installed authority' USING ERRCODE = '42501';
  END IF;
  IF action_decision IS DISTINCT FROM 'deny' AND NOT clockgrove.has_runtime_context(tenant) THEN
    RAISE EXCEPTION 'only a tenant member can be allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.tenants WHERE tenant_id = tenant) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('operator:' || tenant || ':' || principal));
  IF (SELECT count(*) FROM (
        SELECT 1 FROM clockgrove.runtime_operator_actions AS recent
         WHERE recent.tenant_id = tenant AND recent.principal_id = principal
           AND recent.acted_at > statement_timestamp() - interval '1 hour'
         LIMIT 300
      ) AS window_rows) >= 300 THEN
    IF action_decision = 'deny' THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'operator action rate limit reached' USING ERRCODE = 'CG013';
  END IF;
  INSERT INTO clockgrove.runtime_operator_actions (
    tenant_id, principal_id, world_id, timeline_id, space_id, action, message_id, decision,
    reason_code
  ) VALUES (
    tenant, principal, action_world_id, action_timeline_id, action_space_id, action_name,
    action_message_id, action_decision, action_reason_code
  );
  DELETE FROM clockgrove.runtime_operator_actions AS expired
   WHERE expired.tenant_id = tenant
     AND expired.action_id IN (
       SELECT candidate.action_id FROM clockgrove.runtime_operator_actions AS candidate
        WHERE candidate.tenant_id = tenant
          AND candidate.acted_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.acted_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     );
END;
$$;

CREATE FUNCTION clockgrove.runtime_operator_action_admitted() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT NOT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
      OR count(*) < 300
    FROM (
      SELECT 1 FROM clockgrove.runtime_operator_actions AS recent
       WHERE recent.tenant_id = clockgrove.runtime_tenant_id()
         AND recent.principal_id = clockgrove.runtime_principal_id()
         AND recent.acted_at > statement_timestamp() - interval '1 hour'
       LIMIT 300
    ) AS window_rows;
$$;

CREATE TABLE clockgrove.authority_decisions (
    tenant_id text NOT NULL,
    authority_decision_id text NOT NULL,
    command_id text NOT NULL,
    outcome text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    action_id text NOT NULL,
    attribution jsonb NOT NULL,
    inputs jsonb NOT NULL,
    reason_code text,
    decided_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT authority_decisions_attribution_check CHECK ((jsonb_typeof(attribution) = 'object'::text)),
    CONSTRAINT authority_decisions_check CHECK (((outcome = 'deny'::text) = (reason_code IS NOT NULL))),
    CONSTRAINT authority_decisions_check1 CHECK ((action_id = (attribution ->> 'causalRootActionId'::text))),
    CONSTRAINT authority_decisions_inputs_check CHECK ((jsonb_typeof(inputs) = 'object'::text)),
    CONSTRAINT authority_decisions_outcome_check CHECK ((outcome = ANY (ARRAY['allow'::text, 'deny'::text])))
);

ALTER TABLE ONLY clockgrove.authority_decisions FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.inspector_accesses (
    tenant_id text NOT NULL,
    access_id bigint NOT NULL,
    principal_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    command_id text,
    decision text NOT NULL,
    reason_code text NOT NULL,
    accessed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    subject text DEFAULT 'causal-chain'::text NOT NULL,
    entry_id text,
    expires_at timestamptz,
    event_check boolean DEFAULT false NOT NULL,
    CONSTRAINT inspector_accesses_command_id_check CHECK ((octet_length(command_id) >= 1)),
    CONSTRAINT inspector_accesses_decision_check CHECK ((decision = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT inspector_accesses_entry_id_check CHECK (((octet_length(entry_id) >= 1) AND ((subject = 'event'::text) OR (octet_length(entry_id) <= 2100)))),
    CONSTRAINT inspector_accesses_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT inspector_accesses_reason_code_check CHECK ((decision = 'deny' AND subject = 'agent-runs' AND entry_id IS NOT DISTINCT FROM 'rerun' AND reason_code = 'rate-limited') OR ((((decision = 'allow'::text) AND (reason_code = ANY (ARRAY['served'::text, 'not-found'::text, 'failed'::text, 'withheld'::text]))) OR ((decision = 'deny'::text) AND (reason_code = ANY (ARRAY['world-participation-absent'::text, 'runtime-grant-missing'::text, 'authority-mismatch'::text, 'preview_credential_denied'::text])))))),
    CONSTRAINT inspector_accesses_space_id_check CHECK ((octet_length(space_id) >= 1)),
    CONSTRAINT inspector_accesses_subject_check CHECK ((subject = ANY (ARRAY['causal-chain'::text, 'runtime-state'::text, 'event'::text, 'scheduled-action'::text, 'client-view'::text, 'agent-runs'::text, 'context-manifest'::text, 'actor-documents'::text, 'usage-events'::text, 'actor-mute'::text, 'actor-policy-bindings'::text, 'actor-policy-retire'::text, 'journal'::text, 'usage-webhook'::text, 'usage-budget'::text, 'usage-admission-hook'::text, 'world-mode'::text, 'preview-activity'::text, 'installation-credential'::text, 'model-provider-credential'::text, 'effect-approval'::text, 'world-offer'::text, 'world-graph'::text, 'decision-cognition'::text, 'counterfactual-why'::text, 'preview-comparison'::text, 'actor-household'::text, 'rule-firing'::text, 'ingestion'::text]))),
    CONSTRAINT inspector_accesses_subject_command CHECK (((subject = 'causal-chain'::text) = (command_id IS NOT NULL))),
    CONSTRAINT inspector_accesses_subject_entry CHECK ((subject = 'agent-runs' AND entry_id IN ('rerun','private-worlds')) OR (((subject = ANY (ARRAY['event'::text, 'scheduled-action'::text, 'usage-webhook'::text, 'usage-budget'::text, 'usage-admission-hook'::text, 'world-mode'::text, 'preview-activity'::text, 'world-offer'::text, 'world-graph'::text, 'decision-cognition'::text, 'counterfactual-why'::text, 'preview-comparison'::text, 'actor-household'::text, 'rule-firing'::text])) = (entry_id IS NOT NULL)))),
    CONSTRAINT inspector_accesses_tenant_id_check CHECK ((octet_length(tenant_id) >= 1)),
    CONSTRAINT inspector_accesses_timeline_id_check CHECK ((octet_length(timeline_id) >= 1)),
    CONSTRAINT inspector_accesses_world_id_check CHECK ((octet_length(world_id) >= 1))
);

ALTER TABLE ONLY clockgrove.inspector_accesses FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.inspector_accesses ALTER COLUMN access_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME clockgrove.inspector_accesses_access_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE clockgrove.runtime_operator_actions (
    tenant_id text NOT NULL,
    action_id bigint NOT NULL,
    principal_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    action text NOT NULL,
    message_id text NOT NULL,
    decision text NOT NULL,
    reason_code text NOT NULL,
    acted_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT runtime_operator_actions_action_check CHECK ((action = ANY (ARRAY['repair-publication'::text, 'replay-message'::text, 'reconcile-publication'::text, 'replace-owner'::text]))),
    CONSTRAINT runtime_operator_actions_check CHECK ((((decision = 'allow'::text) AND (reason_code = ANY (ARRAY['repaired'::text, 'replayed'::text, 'reconciled'::text, 'not-found'::text, 'not-failed'::text, 'not-published'::text, 'replaced'::text, 'already-near'::text, 'none-nearer'::text, 'busy'::text, 'failed'::text]))) OR ((decision = 'deny'::text) AND (reason_code = ANY (ARRAY['world-participation-absent'::text, 'runtime-grant-missing'::text, 'authority-mismatch'::text]))))),
    CONSTRAINT runtime_operator_actions_decision_check CHECK ((decision = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT runtime_operator_actions_message_id_check CHECK (((octet_length(message_id) >= 1) AND (octet_length(message_id) <= 1024))),
    CONSTRAINT runtime_operator_actions_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT runtime_operator_actions_space_id_check CHECK (((octet_length(space_id) >= 1) AND (octet_length(space_id) <= 1024))),
    CONSTRAINT runtime_operator_actions_tenant_id_check CHECK (((octet_length(tenant_id) >= 1) AND (octet_length(tenant_id) <= 1024))),
    CONSTRAINT runtime_operator_actions_timeline_id_check CHECK (((octet_length(timeline_id) >= 1) AND (octet_length(timeline_id) <= 1024))),
    CONSTRAINT runtime_operator_actions_world_id_check CHECK (((octet_length(world_id) >= 1) AND (octet_length(world_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.runtime_operator_actions FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.runtime_operator_actions ALTER COLUMN action_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME clockgrove.runtime_operator_actions_action_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE clockgrove_management.identity_links (
    issuer text NOT NULL,
    subject text NOT NULL,
    external_identity_id text NOT NULL,
    principal_id text NOT NULL,
    revoked_at timestamp with time zone,
    linked_by_issuer text,
    linked_by_subject text,
    linked_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT identity_links_linked_by CHECK (((linked_by_issuer IS NULL) = (linked_by_subject IS NULL)))
);

ALTER TABLE ONLY clockgrove_management.identity_links FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_management.principals (
    principal_id text NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT principals_not_system CHECK (("left"(principal_id, 7) <> 'system:'::text))
);

ALTER TABLE ONLY clockgrove_management.principals FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_management.workspace_memberships (
    tenant_id text NOT NULL,
    principal_id text NOT NULL,
    membership_id text NOT NULL,
    roles text[] NOT NULL,
    grants text[] NOT NULL,
    revoked_at timestamp with time zone
);

ALTER TABLE ONLY clockgrove_management.workspace_memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_pkey PRIMARY KEY (tenant_id, authority_decision_id);

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_authority_decision_id_command_key UNIQUE (tenant_id, authority_decision_id, command_id);

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_command_id_key UNIQUE (tenant_id, command_id);

ALTER TABLE ONLY clockgrove.inspector_accesses
    ADD CONSTRAINT inspector_accesses_pkey PRIMARY KEY (tenant_id, access_id);

ALTER TABLE ONLY clockgrove.runtime_operator_actions
    ADD CONSTRAINT runtime_operator_actions_pkey PRIMARY KEY (tenant_id, action_id);

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_external_identity_id_key UNIQUE (external_identity_id);

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_pkey PRIMARY KEY (issuer, subject);

ALTER TABLE ONLY clockgrove_management.principals
    ADD CONSTRAINT principals_pkey PRIMARY KEY (principal_id);

ALTER TABLE ONLY clockgrove_management.workspace_memberships
    ADD CONSTRAINT workspace_memberships_membership_id_key UNIQUE (membership_id);

ALTER TABLE ONLY clockgrove_management.workspace_memberships
    ADD CONSTRAINT workspace_memberships_pkey PRIMARY KEY (tenant_id, principal_id);

CREATE INDEX inspector_accesses_principal_accessed_at ON clockgrove.inspector_accesses USING btree (tenant_id, principal_id, accessed_at);

CREATE INDEX inspector_accesses_tenant_accessed_at ON clockgrove.inspector_accesses USING btree (tenant_id, accessed_at);

CREATE INDEX runtime_operator_actions_principal_acted_at ON clockgrove.runtime_operator_actions USING btree (tenant_id, principal_id, acted_at);

CREATE INDEX runtime_operator_actions_tenant_acted_at ON clockgrove.runtime_operator_actions USING btree (tenant_id, acted_at);

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.inspector_accesses
    ADD CONSTRAINT inspector_accesses_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.runtime_operator_actions
    ADD CONSTRAINT runtime_operator_actions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES clockgrove_management.principals(principal_id);

ALTER TABLE ONLY clockgrove_management.workspace_memberships
    ADD CONSTRAINT workspace_memberships_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES clockgrove_management.principals(principal_id);

ALTER TABLE clockgrove.authority_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.inspector_accesses ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.runtime_operator_actions ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove.authority_decisions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (tenant_id = clockgrove.runtime_tenant_id() AND (SELECT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())));

CREATE POLICY tenant_isolation ON clockgrove.inspector_accesses USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.runtime_operator_actions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

-- Authoring and owner copies share publication, but a player's decision carries
-- only their real play grant. Check ownership again against the decision's member.
CREATE FUNCTION clockgrove.fork_decision_allowed(t text,w text,tl text,inputs jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF inputs->'grants' ? 'runtime:world-author' THEN RETURN true; END IF;
  RETURN inputs->'grants' ? 'runtime:world-command'
    AND inputs->>'principalId'=clockgrove.runtime_principal_id()
    AND EXISTS (WITH current_members AS (
      SELECT m.space_id,m.membership_id FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.membership_id)=(t,w,tl,inputs->>'worldMembershipId')
        AND clockgrove.membership_in_force(m))
      SELECT FROM current_members WHERE clockgrove.fork_point_owner(t,w,tl,space_id,membership_id));
END $$;
REVOKE ALL ON FUNCTION clockgrove.fork_decision_allowed(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_decision_allowed(text,text,text,jsonb) TO clockgrove_runtime;

CREATE POLICY timeline_fork_writer ON clockgrove.timelines AS RESTRICTIVE FOR INSERT WITH CHECK (((kind = 'live'::text) OR ((parent_timeline_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = timelines.tenant_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = timelines.world_id) AND (decision.timeline_id = timelines.parent_timeline_id) AND clockgrove.fork_decision_allowed(decision.tenant_id,decision.world_id,decision.timeline_id,decision.inputs) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))))));

ALTER TABLE clockgrove_management.identity_links ENABLE ROW LEVEL SECURITY;

CREATE POLICY identity_lookup ON clockgrove_management.identity_links FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND (((issuer = current_setting('lookup.issuer'::text, true)) AND (subject = current_setting('lookup.subject'::text, true))) OR (external_identity_id = current_setting('lookup.identity'::text, true)))));

CREATE POLICY principal_lookup ON clockgrove_management.principals FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND ((principal_id = current_setting('app.principal_id'::text, true)) OR (EXISTS ( SELECT 1
   FROM clockgrove_management.identity_links link
  WHERE ((link.principal_id = principals.principal_id) AND (((link.issuer = current_setting('lookup.issuer'::text, true)) AND (link.subject = current_setting('lookup.subject'::text, true))) OR (link.external_identity_id = current_setting('lookup.identity'::text, true)))))))));

ALTER TABLE clockgrove_management.principals ENABLE ROW LEVEL SECURITY;

CREATE POLICY workspace_lookup ON clockgrove_management.workspace_memberships FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND (tenant_id = current_setting('app.tenant_id'::text, true)) AND (principal_id = current_setting('app.principal_id'::text, true))));

ALTER TABLE clockgrove_management.workspace_memberships ENABLE ROW LEVEL SECURITY;

-- The Management connection's one write: link a trusted issuer's subject to a live principal. A pair
-- is linked once and never re-pointed, so an existing pair, revoked or not, returns false and changes
-- nothing. The row records who linked it (the linking identity's issuer and subject) and when. An
-- empty or padded issuer or subject, of the link or of its linker, or an absent or revoked principal,
-- raises 22023.
CREATE FUNCTION clockgrove_management.link_identity(link_issuer text, link_subject text, link_principal_id text, link_external_identity_id text, linker_issuer text, linker_subject text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove_management'
    AS $$
DECLARE
  inserted integer;
BEGIN
  IF coalesce(link_issuer, '') = '' OR coalesce(link_subject, '') = ''
     OR btrim(link_issuer) <> link_issuer OR btrim(link_subject) <> link_subject
     OR coalesce(linker_issuer, '') = '' OR coalesce(linker_subject, '') = ''
     OR btrim(linker_issuer) <> linker_issuer OR btrim(linker_subject) <> linker_subject THEN
    RAISE EXCEPTION 'identity link needs an unpadded issuer and subject, and its linker''s' USING ERRCODE = '22023';
  END IF;
  -- FOR SHARE holds the principal live until the link commits.
  PERFORM 1 FROM clockgrove_management.principals AS principal
    WHERE principal.principal_id = link_principal_id AND principal.revoked_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'identity link needs a live principal' USING ERRCODE = '22023';
  END IF;
  INSERT INTO clockgrove_management.identity_links
      (issuer, subject, external_identity_id, principal_id, linked_by_issuer, linked_by_subject)
    VALUES (link_issuer, link_subject, link_external_identity_id, link_principal_id, linker_issuer, linker_subject)
    ON CONFLICT ON CONSTRAINT identity_links_pkey DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted = 1;
END;
$$;

-- Only occupancy expires. The timeline owns these places, never the visitor's history.
CREATE TABLE clockgrove_management.guest_places (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  last_seen bigint NOT NULL,
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines (tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove_management.guest_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_management.guest_places FORCE ROW LEVEL SECURITY;

-- Only the issuer sees pass words. A digest identifies retries even after its
-- short-lived pass is gone. The binding survives the loss of either membership.
CREATE TABLE clockgrove_management.guest_claims (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  guest_id text NOT NULL,
  account_id text NOT NULL,
  pass_digest text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, world_id, guest_id),
  UNIQUE (tenant_id, world_id, account_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds (tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove_management.guest_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_management.guest_claims FORCE ROW LEVEL SECURITY;

-- The public id follows the player through spaces and returns in just this world.
-- Only the admission functions can derive one from the private principal.
CREATE FUNCTION clockgrove.world_player_persona(t text, w text, person text, guest boolean) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog AS $$
  SELECT (CASE WHEN guest THEN 'persona-guest-' ELSE 'persona-player-' END) ||
    left(encode(sha256(convert_to(jsonb_build_array(t, w, person)::text, 'UTF8')), 'hex'), 16)
$$;
REVOKE ALL ON FUNCTION clockgrove.world_player_persona(text,text,text,boolean) FROM PUBLIC;

-- Admit a guest to every space of one live timeline. The management identity and
-- principal follow the guest across worlds. Only the world persona is public.
-- Re-admission adds only the spaces the guest still lacks; an existing membership, revoked or
-- banned, is never touched. A pair already linked to another principal, a revoked guest, an empty
-- or padded issuer or subject, or a world that is not ready or a timeline that is not live and
-- active raises 22023. A town timeline at its operator's limit refuses a further guest with 53400
-- 'world-full'. The original 1024 places and the operator rule's 14 idle days are the defaults.
-- Only a world whose installed policy allows the requested kind of entry admits a
-- guest, and only of a private-game guest issuer (`urn:clockgrove:private-games` or an origin's
-- `/private-games`): any other world or issuer raises 42501. The definer (the migrator) bypasses
-- row-level security.
CREATE FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) RETURNS TABLE(admitted_principal_id text, admitted_persona_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  h text;
  guest text;
  persona text;
  linked text;
  playing boolean := current_setting('app.guest_activity', true) IS NOT DISTINCT FROM 'on';
  kept boolean;
  private_entry boolean := current_setting('app.private_guest_entry', true) IS NOT DISTINCT FROM 'on';
  policy jsonb;
  shared boolean;
  private_allowed boolean;
  played bigint;
  idle_days bigint;
  cutoff bigint;
  capacity integer;
BEGIN
  IF coalesce(guest_issuer, '') = '' OR coalesce(guest_subject, '') = ''
     OR btrim(guest_issuer) <> guest_issuer OR btrim(guest_subject) <> guest_subject THEN
    RAISE EXCEPTION 'guest admission needs an unpadded issuer and subject' USING ERRCODE = '22023';
  END IF;
  -- FOR SHARE holds the world and timeline as they are until the admission commits.
  PERFORM 1 FROM clockgrove.worlds AS world
    JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
    WHERE world.tenant_id = guest_tenant_id AND world.world_id = guest_world_id
      AND world.lifecycle_status = 'ready' AND timeline.timeline_id = guest_timeline_id
      AND timeline.kind = 'live' AND timeline.state = 'active'
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guest admission needs a ready world and a live timeline' USING ERRCODE = '22023';
  END IF;
  IF guest_issuer <> 'urn:clockgrove:private-games'
     AND guest_issuer !~ '^https://[^/?#[:space:]]+/private-games$' THEN
    RAISE EXCEPTION 'guest admission needs a private-game guest issuer' USING ERRCODE = '42501';
  END IF;
  -- The world's own opt-in, as its installed pack declares it: never the caller's word.
  SELECT convert_from(resource.content, 'UTF8')::jsonb INTO policy
    FROM clockgrove_birth.pack_installations AS installation
    JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
    WHERE installation.tenant_id = guest_tenant_id AND installation.world_id = guest_world_id
      AND resource.resource_kind = 'policies'
      AND convert_from(resource.content, 'UTF8')::jsonb->>'type' = 'clockgrove.visitor-policy';
  shared := coalesce(policy->'sharedGuests' = 'true'::jsonb, false);
  private_allowed := coalesce(policy->'privateGuests' = 'true'::jsonb, shared);
  kept := EXISTS (SELECT FROM clockgrove_birth.kept_worlds AS k
      WHERE k.tenant_id = guest_tenant_id AND k.world_id = guest_world_id);
  IF NOT (CASE WHEN kept OR private_entry THEN private_allowed ELSE shared END) THEN
    RAISE EXCEPTION 'this world does not let guests join its shared space' USING ERRCODE = '42501';
  END IF;
  h := encode(sha256(convert_to(guest_issuer || E'\n' || guest_subject, 'UTF8')), 'hex');
  guest := 'guest:' || h;
  -- Use the id recorded with the player's body, including on a kept-world return.
  SELECT m.persona_id INTO persona FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) =
          (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
      AND clockgrove.membership_in_force(m)
    ORDER BY m.space_id COLLATE "C" LIMIT 1;
  -- Only a guest already admitted from town may return to a kept world.
  IF kept AND NOT FOUND THEN
    RAISE EXCEPTION 'a private world is entered by invitation' USING ERRCODE = '42501';
  END IF;
  persona := coalesce(persona, clockgrove.world_player_persona(guest_tenant_id, guest_world_id, guest, true));
  -- Ordinary authorized activity may renew a place, never create a link or membership.
  IF NOT playing THEN
    INSERT INTO clockgrove_management.principals (principal_id, revoked_at) VALUES (guest, NULL)
      ON CONFLICT ON CONSTRAINT principals_pkey DO NOTHING;
    INSERT INTO clockgrove_management.identity_links
        (issuer, subject, external_identity_id, principal_id, linked_by_issuer, linked_by_subject)
      VALUES (guest_issuer, guest_subject, 'identity-guest-' || h, guest, guest_issuer, guest_subject)
      ON CONFLICT ON CONSTRAINT identity_links_pkey DO NOTHING;
  END IF;
  SELECT link.principal_id INTO linked FROM clockgrove_management.identity_links AS link
    JOIN clockgrove_management.principals AS principal USING (principal_id)
    WHERE link.issuer = guest_issuer AND link.subject = guest_subject
      AND link.revoked_at IS NULL AND principal.revoked_at IS NULL
    FOR KEY SHARE OF principal;
  IF linked IS DISTINCT FROM guest THEN
    RAISE EXCEPTION 'guest identity is linked elsewhere or revoked' USING ERRCODE = '22023';
  END IF;
  IF NOT kept AND shared THEN
    -- Recheck after the previous admission commits, including for returning identities.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
    IF EXISTS (SELECT FROM clockgrove_management.guest_claims c
        WHERE (c.tenant_id,c.world_id,c.guest_id)=(guest_tenant_id,guest_world_id,guest)) THEN
      IF NOT private_entry THEN
        RAISE EXCEPTION 'guest-signed-in' USING ERRCODE = '42501';
      END IF;
      RETURN QUERY SELECT guest, persona;
      RETURN;
    END IF;
    SELECT coalesce(max(p.simulation_time), 0) INTO played FROM clockgrove.partition_states p
      WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id);
    SELECT g.guest_limit, r.guest_idle_days INTO capacity, idle_days
      FROM clockgrove_birth.world_start_rules r
      LEFT JOIN clockgrove_birth.guest_limits g USING (tenant_id)
      WHERE r.tenant_id = guest_tenant_id;
    -- Simulation milliseconds, including time advanced by play. A paused clock costs no days.
    cutoff := played - coalesce(idle_days, 14) * 86400000;
    IF NOT EXISTS (SELECT FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id, p.principal_id) =
              (guest_tenant_id, guest_world_id, guest_timeline_id, guest)
          AND p.last_seen > cutoff) THEN
      DELETE FROM clockgrove_management.guest_places p
        WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)
          AND (p.last_seen <= cutoff
            OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
              WHERE (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) =
                    (p.tenant_id, p.world_id, p.timeline_id, p.principal_id)
                AND 'world-guest' = ANY (m.roles) AND clockgrove.membership_in_force(m)));
      IF (SELECT count(*) >= coalesce(capacity, 1024)
          FROM clockgrove_management.guest_places p
          WHERE (p.tenant_id, p.world_id, p.timeline_id) = (guest_tenant_id, guest_world_id, guest_timeline_id)) THEN
        RAISE EXCEPTION 'world-full' USING ERRCODE = '53400';
      END IF;
    END IF;
    INSERT INTO clockgrove_management.guest_places AS p VALUES
      (guest_tenant_id, guest_world_id, guest_timeline_id, guest, played)
      ON CONFLICT (tenant_id, world_id, timeline_id, principal_id)
      DO UPDATE SET last_seen = excluded.last_seen WHERE p.last_seen <> excluded.last_seen;
  END IF;
  IF playing THEN
    RETURN QUERY SELECT guest, persona;
    RETURN;
  END IF;
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (guest_tenant_id, guest)
    ON CONFLICT ON CONSTRAINT tenant_principals_pkey DO NOTHING;
  -- A space the guest already has a membership of, revoked or banned included, keeps it untouched.
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT DISTINCT guest_tenant_id, guest_world_id, guest_timeline_id, p.space_id, guest,
        'membership-guest-' || left(h, 16) || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        persona, ARRAY['world-member', 'world-guest'],
        CASE WHEN shared OR kept THEN ARRAY['runtime:world-observe', 'runtime:world-command']
          ELSE ARRAY['runtime:private-world-entry'] END,
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb, now()
      FROM clockgrove.timeline_partitions AS p
      WHERE p.tenant_id = guest_tenant_id AND p.world_id = guest_world_id
        AND p.timeline_id = guest_timeline_id
    ON CONFLICT DO NOTHING;
  RETURN QUERY SELECT guest, persona;
END;
$$;

GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_management_reader;
GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_guest_admission;

REVOKE ALL ON FUNCTION clockgrove.inspector_allowance_spent(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.inspector_access_admitted() FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.inspector_access_admitted() TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text, access_entry_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_inspector_access(access_world_id text, access_timeline_id text, access_space_id text, access_command_id text, access_decision text, access_reason_code text, access_subject text, access_entry_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_runtime_operator_action(action_world_id text, action_timeline_id text, action_space_id text, action_name text, action_message_id text, action_decision text, action_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_runtime_operator_action(action_world_id text, action_timeline_id text, action_space_id text, action_name text, action_message_id text, action_decision text, action_reason_code text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_operator_action_admitted() FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_operator_action_admitted() TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.authority_decisions TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove_management.link_identity(link_issuer text, link_subject text, link_principal_id text, link_external_identity_id text, linker_issuer text, linker_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_management.link_identity(link_issuer text, link_subject text, link_principal_id text, link_external_identity_id text, linker_issuer text, linker_subject text) TO clockgrove_management_reader;

REVOKE ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) TO clockgrove_guest_admission;

GRANT SELECT ON TABLE clockgrove_management.identity_links TO clockgrove_management_reader;

GRANT SELECT ON TABLE clockgrove_management.principals TO clockgrove_management_reader;

GRANT SELECT ON TABLE clockgrove_management.workspace_memberships TO clockgrove_management_reader;
