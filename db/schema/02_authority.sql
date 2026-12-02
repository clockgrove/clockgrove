-- Authentication, management identity, authority decisions and operator audit.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA clockgrove_auth;

CREATE SCHEMA clockgrove_management;

CREATE FUNCTION clockgrove.inspector_access_admitted() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT NOT clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
      OR count(*) < 300
    FROM (
      SELECT 1 FROM clockgrove.inspector_accesses AS recent
       WHERE recent.tenant_id = clockgrove.runtime_tenant_id()
         AND recent.principal_id = clockgrove.runtime_principal_id()
         AND recent.accessed_at > statement_timestamp() - interval '1 hour'
       LIMIT 300
    ) AS window_rows;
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
  IF (SELECT count(*) FROM (
        SELECT 1 FROM clockgrove.inspector_accesses AS recent
         WHERE recent.tenant_id = tenant AND recent.principal_id = principal
           AND recent.accessed_at > statement_timestamp() - interval '1 hour'
         LIMIT 300
      ) AS window_rows) >= 300 THEN
    IF access_decision = 'deny' THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'inspector access rate limit reached' USING ERRCODE = 'CG013';
  END IF;
  INSERT INTO clockgrove.inspector_accesses (
    tenant_id, principal_id, world_id, timeline_id, space_id, command_id, decision, reason_code,
    subject, entry_id
  ) VALUES (
    tenant, principal, access_world_id, access_timeline_id, access_space_id, access_command_id,
    access_decision, access_reason_code, access_subject, access_entry_id
  );
  DELETE FROM clockgrove.inspector_accesses AS expired
   WHERE expired.tenant_id = tenant
     AND expired.access_id IN (
       SELECT candidate.access_id FROM clockgrove.inspector_accesses AS candidate
        WHERE candidate.tenant_id = tenant
          AND candidate.accessed_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.accessed_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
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

CREATE FUNCTION clockgrove_auth.bound_mcp_credential() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove_auth'
    AS $$
DECLARE
  total bigint;
  subject_total bigint;
  maximum integer;
  minute_start timestamptz;
BEGIN
  PERFORM clockgrove_auth.retire_mcp_credentials();
  minute_start := date_trunc('minute', clock_timestamp());
  -- Decision: at most 240 committed credential rows/minute across public issuance;
  -- dependent rows count too. Failed transactions retain neither rows nor capacity.
  INSERT INTO clockgrove_auth.mcp_issuance_budget VALUES (true, minute_start, 0)
    ON CONFLICT (singleton) DO NOTHING;
  UPDATE clockgrove_auth.mcp_issuance_budget SET
    insertions = CASE WHEN window_start < minute_start THEN 1 ELSE insertions + 1 END,
    window_start = greatest(window_start, minute_start)
    WHERE singleton AND (window_start < minute_start OR insertions < 240);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MCP credential capacity exhausted' USING ERRCODE = '54000';
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'apikey' THEN
      SELECT count(*), count(*) FILTER (WHERE "referenceId" = NEW."referenceId") INTO total, subject_total FROM clockgrove_auth.apikey;
      maximum := 16384; -- 1024 subjects at their 16-key cap, an installation storage bound.
      IF subject_total >= 16 THEN RAISE EXCEPTION 'MCP credential capacity exhausted' USING ERRCODE = '54000'; END IF;
    WHEN 'oauthClient' THEN
      SELECT count(*) INTO total FROM clockgrove_auth."oauthClient";
      maximum := 1024;
    WHEN 'oauthAccessToken' THEN
      -- The SDK consumes authorization codes before creating the token and does not
      -- recheck consent. Fence an in-flight exchange against committed revocation.
      IF NOT EXISTS (SELECT 1 FROM clockgrove_auth."oauthConsent" consent
        WHERE consent."clientId" = NEW."clientId" AND consent."userId" = NEW."userId"
          AND consent.scopes @> NEW.scopes
          AND coalesce(consent.resources, '[]'::jsonb) @> coalesce(NEW.resources, '[]'::jsonb)) THEN
        RAISE EXCEPTION 'MCP consent required' USING ERRCODE = '42501';
      END IF;
      SELECT count(*), count(*) FILTER (WHERE "userId" = NEW."userId") INTO total, subject_total FROM clockgrove_auth."oauthAccessToken";
      maximum := 65536; -- 1024 subjects at their 64-token cap.
      IF subject_total >= 64 THEN RAISE EXCEPTION 'MCP credential capacity exhausted' USING ERRCODE = '54000'; END IF;
    WHEN 'oauthConsent' THEN
      SELECT count(*), count(*) FILTER (WHERE "userId" = NEW."userId") INTO total, subject_total FROM clockgrove_auth."oauthConsent";
      maximum := 65536;
      IF subject_total >= 64 THEN RAISE EXCEPTION 'MCP credential capacity exhausted' USING ERRCODE = '54000'; END IF;
    WHEN 'verification' THEN
      SELECT count(*) INTO total FROM clockgrove_auth.verification;
      maximum := 2048;
    ELSE
      RAISE EXCEPTION 'unsupported MCP credential' USING ERRCODE = '42501';
  END CASE;
  IF total >= maximum THEN
    RAISE EXCEPTION 'MCP credential capacity exhausted' USING ERRCODE = '54000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove_auth.retire_mcp_credentials() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove_auth'
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(167, 63);
  DELETE FROM clockgrove_auth.apikey WHERE "expiresAt" <= clock_timestamp() OR "enabled" = false;
  DELETE FROM clockgrove_auth."oauthAccessToken" WHERE "expiresAt" <= clock_timestamp() OR revoked IS NOT NULL;
  DELETE FROM clockgrove_auth."oauthRefreshToken" WHERE "expiresAt" <= clock_timestamp() OR revoked IS NOT NULL;
  DELETE FROM clockgrove_auth."oauthClientAssertion" WHERE "expiresAt" <= clock_timestamp();
  DELETE FROM clockgrove_auth.verification WHERE "expiresAt" <= clock_timestamp();
  DELETE FROM clockgrove_auth."oauthClient" WHERE "createdAt" < clock_timestamp() - interval '30 days';
  DELETE FROM clockgrove_auth."oauthConsent" WHERE "updatedAt" < clock_timestamp() - interval '30 days';
END;
$$;

CREATE FUNCTION clockgrove_auth.revoke_mcp_consent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove_auth'
    AS $$
BEGIN
  -- Shares issuance's transaction fence, so a token created by an exchange that
  -- already consumed its code is either deleted here or refused by live consent.
  PERFORM pg_advisory_xact_lock(167, 63);
  DELETE FROM clockgrove_auth.verification WHERE CASE WHEN value IS JSON OBJECT THEN
    value::jsonb->>'type' = 'authorization_code'
      AND value::jsonb->>'userId' = OLD."userId"
      AND value::jsonb #>> '{query,client_id}' = OLD."clientId"
    ELSE false END;
  DELETE FROM clockgrove_auth."oauthAccessToken" WHERE "clientId" = OLD."clientId" AND "userId" = OLD."userId";
  DELETE FROM clockgrove_auth."oauthRefreshToken" WHERE "clientId" = OLD."clientId" AND "userId" = OLD."userId";
  RETURN OLD;
END;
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
    CONSTRAINT inspector_accesses_command_id_check CHECK (((octet_length(command_id) >= 1) AND (octet_length(command_id) <= 1024))),
    CONSTRAINT inspector_accesses_decision_check CHECK ((decision = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT inspector_accesses_entry_id_check CHECK (((octet_length(entry_id) >= 1) AND (octet_length(entry_id) <= 2100))),
    CONSTRAINT inspector_accesses_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT inspector_accesses_reason_code_check CHECK ((((decision = 'allow'::text) AND (reason_code = ANY (ARRAY['served'::text, 'not-found'::text, 'failed'::text, 'withheld'::text]))) OR ((decision = 'deny'::text) AND (reason_code = ANY (ARRAY['world-participation-absent'::text, 'runtime-grant-missing'::text, 'authority-mismatch'::text]))))),
    CONSTRAINT inspector_accesses_space_id_check CHECK (((octet_length(space_id) >= 1) AND (octet_length(space_id) <= 1024))),
    CONSTRAINT inspector_accesses_subject_check CHECK ((subject = ANY (ARRAY['causal-chain'::text, 'runtime-state'::text, 'event'::text, 'scheduled-action'::text, 'client-view'::text, 'agent-runs'::text, 'context-manifest'::text, 'actor-documents'::text, 'usage-events'::text, 'actor-mute'::text, 'journal'::text, 'usage-webhook'::text, 'usage-budget'::text, 'usage-admission-hook'::text, 'world-mode'::text, 'world-offer'::text, 'world-graph'::text, 'decision-cognition'::text, 'ingestion'::text]))),
    CONSTRAINT inspector_accesses_subject_command CHECK (((subject = 'causal-chain'::text) = (command_id IS NOT NULL))),
    CONSTRAINT inspector_accesses_subject_entry CHECK (((subject = ANY (ARRAY['event'::text, 'scheduled-action'::text, 'usage-webhook'::text, 'usage-budget'::text, 'usage-admission-hook'::text, 'world-mode'::text, 'world-offer'::text, 'world-graph'::text, 'decision-cognition'::text])) = (entry_id IS NOT NULL))),
    CONSTRAINT inspector_accesses_tenant_id_check CHECK (((octet_length(tenant_id) >= 1) AND (octet_length(tenant_id) <= 1024))),
    CONSTRAINT inspector_accesses_timeline_id_check CHECK (((octet_length(timeline_id) >= 1) AND (octet_length(timeline_id) <= 1024))),
    CONSTRAINT inspector_accesses_world_id_check CHECK (((octet_length(world_id) >= 1) AND (octet_length(world_id) <= 1024)))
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
    CONSTRAINT runtime_operator_actions_action_check CHECK ((action = ANY (ARRAY['repair-publication'::text, 'replay-message'::text]))),
    CONSTRAINT runtime_operator_actions_check CHECK ((((decision = 'allow'::text) AND (reason_code = ANY (ARRAY['repaired'::text, 'replayed'::text, 'not-found'::text, 'not-failed'::text, 'not-published'::text, 'failed'::text]))) OR ((decision = 'deny'::text) AND (reason_code = ANY (ARRAY['world-participation-absent'::text, 'runtime-grant-missing'::text, 'authority-mismatch'::text]))))),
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

CREATE TABLE clockgrove_auth.account (
    id text NOT NULL,
    "accountId" text NOT NULL,
    "providerId" text NOT NULL,
    "userId" text NOT NULL,
    "accessToken" text,
    "refreshToken" text,
    "idToken" text,
    "accessTokenExpiresAt" timestamp with time zone,
    "refreshTokenExpiresAt" timestamp with time zone,
    scope text,
    password text,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE clockgrove_auth.apikey (
    id text NOT NULL,
    "configId" text DEFAULT 'default'::text NOT NULL,
    name text,
    start text,
    "referenceId" text NOT NULL,
    prefix text,
    key text NOT NULL,
    "refillInterval" integer,
    "refillAmount" integer,
    "lastRefillAt" timestamp with time zone,
    enabled boolean DEFAULT true,
    "rateLimitEnabled" boolean DEFAULT true,
    "rateLimitTimeWindow" integer DEFAULT 86400000,
    "rateLimitMax" integer DEFAULT 10,
    "requestCount" integer DEFAULT 0,
    remaining integer,
    "lastRequest" timestamp with time zone,
    "expiresAt" timestamp with time zone,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    permissions text,
    metadata text
);

CREATE TABLE clockgrove_auth.mcp_issuance_budget (
    singleton boolean NOT NULL,
    window_start timestamp with time zone NOT NULL,
    insertions integer NOT NULL,
    CONSTRAINT mcp_issuance_budget_insertions_check CHECK (((insertions >= 0) AND (insertions <= 240))),
    CONSTRAINT mcp_issuance_budget_singleton_check CHECK (singleton)
);

CREATE TABLE clockgrove_auth."oauthAccessToken" (
    id text NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" text,
    "userId" text,
    "referenceId" text,
    "authorizationCodeId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    "refreshId" text,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL
);

CREATE TABLE clockgrove_auth."oauthClient" (
    id text NOT NULL,
    "clientId" text NOT NULL,
    "clientSecret" text,
    "clientDiscoveryId" text,
    disabled boolean DEFAULT false,
    "skipConsent" boolean,
    "enableEndSession" boolean,
    "subjectType" text,
    scopes jsonb,
    "clientCredentialsScopes" jsonb DEFAULT '[]'::jsonb,
    "userId" text,
    "createdAt" timestamp with time zone,
    "updatedAt" timestamp with time zone,
    name text,
    uri text,
    icon text,
    contacts jsonb,
    tos text,
    policy text,
    "softwareId" text,
    "softwareVersion" text,
    "softwareStatement" text,
    "redirectUris" jsonb NOT NULL,
    "postLogoutRedirectUris" jsonb,
    "backchannelLogoutUri" text,
    "backchannelLogoutSessionRequired" boolean,
    "tokenEndpointAuthMethod" text,
    "applicationType" text,
    jwks text,
    "jwksUri" text,
    "grantTypes" jsonb,
    "responseTypes" jsonb,
    "requirePKCE" boolean,
    "dpopBoundAccessTokens" boolean DEFAULT false,
    "referenceId" text,
    metadata jsonb
);

CREATE TABLE clockgrove_auth."oauthClientAssertion" (
    id text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL
);

CREATE TABLE clockgrove_auth."oauthClientResource" (
    id text NOT NULL,
    "clientId" text NOT NULL,
    "resourceId" text NOT NULL,
    metadata jsonb,
    "createdAt" timestamp with time zone
);

CREATE TABLE clockgrove_auth."oauthConsent" (
    id text NOT NULL,
    "clientId" text NOT NULL,
    "userId" text,
    "referenceId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    scopes jsonb NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE clockgrove_auth."oauthRefreshToken" (
    id text NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" text,
    "userId" text NOT NULL,
    "referenceId" text,
    "authorizationCodeId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    "rotatedAt" timestamp with time zone,
    "rotationReplayResponse" text,
    "rotationReplayExpiresAt" timestamp with time zone,
    "authTime" timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL
);

CREATE TABLE clockgrove_auth."oauthResource" (
    id text NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    "accessTokenTtl" integer,
    "refreshTokenTtl" integer,
    "signingAlgorithm" text,
    "signingKeyId" text,
    "allowedScopes" jsonb,
    "customClaims" jsonb,
    "dpopBoundAccessTokensRequired" boolean DEFAULT false,
    disabled boolean DEFAULT false,
    "createdAt" timestamp with time zone,
    "updatedAt" timestamp with time zone,
    "policyVersion" integer DEFAULT 1,
    metadata jsonb
);

CREATE TABLE clockgrove_auth.session (
    id text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    token text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    "ipAddress" text,
    "userAgent" text,
    "userId" text NOT NULL
);

CREATE TABLE clockgrove_auth."user" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    "emailVerified" boolean DEFAULT false NOT NULL,
    image text,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE clockgrove_auth.verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE clockgrove_management.identity_links (
    environment text NOT NULL,
    subject text NOT NULL,
    external_identity_id text NOT NULL,
    principal_id text NOT NULL,
    revoked_at timestamp with time zone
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

ALTER TABLE ONLY clockgrove_auth.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth.apikey
    ADD CONSTRAINT apikey_pkey PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth.mcp_issuance_budget
    ADD CONSTRAINT mcp_issuance_budget_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_token_key" UNIQUE (token);

ALTER TABLE ONLY clockgrove_auth."oauthClientAssertion"
    ADD CONSTRAINT "oauthClientAssertion_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthClientResource"
    ADD CONSTRAINT "oauthClientResource_clientId_resourceId_key" UNIQUE ("clientId", "resourceId");

ALTER TABLE ONLY clockgrove_auth."oauthClientResource"
    ADD CONSTRAINT "oauthClientResource_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthClient"
    ADD CONSTRAINT "oauthClient_clientId_key" UNIQUE ("clientId");

ALTER TABLE ONLY clockgrove_auth."oauthClient"
    ADD CONSTRAINT "oauthClient_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthConsent"
    ADD CONSTRAINT "oauthConsent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_token_key" UNIQUE (token);

ALTER TABLE ONLY clockgrove_auth."oauthResource"
    ADD CONSTRAINT "oauthResource_identifier_key" UNIQUE (identifier);

ALTER TABLE ONLY clockgrove_auth."oauthResource"
    ADD CONSTRAINT "oauthResource_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth.session
    ADD CONSTRAINT session_token_key UNIQUE (token);

ALTER TABLE ONLY clockgrove_auth."user"
    ADD CONSTRAINT user_email_key UNIQUE (email);

ALTER TABLE ONLY clockgrove_auth."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_auth.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_external_identity_id_key UNIQUE (external_identity_id);

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_pkey PRIMARY KEY (environment, subject);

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

CREATE INDEX account_user_idx ON clockgrove_auth.account USING btree ("userId");

CREATE INDEX "apikey_configId_idx" ON clockgrove_auth.apikey USING btree ("configId");

CREATE INDEX apikey_key_idx ON clockgrove_auth.apikey USING btree (key);

CREATE INDEX "apikey_referenceId_idx" ON clockgrove_auth.apikey USING btree ("referenceId");

CREATE INDEX mcp_access_expiry_idx ON clockgrove_auth."oauthAccessToken" USING btree ("expiresAt");

CREATE INDEX mcp_client_retirement_idx ON clockgrove_auth."oauthClient" USING btree ("createdAt");

CREATE INDEX mcp_consent_retirement_idx ON clockgrove_auth."oauthConsent" USING btree ("updatedAt");

CREATE INDEX mcp_key_expiry_idx ON clockgrove_auth.apikey USING btree ("expiresAt");

CREATE INDEX mcp_refresh_expiry_idx ON clockgrove_auth."oauthRefreshToken" USING btree ("expiresAt");

CREATE INDEX "oauthAccessToken_authorizationCodeId_idx" ON clockgrove_auth."oauthAccessToken" USING btree ("authorizationCodeId");

CREATE INDEX "oauthAccessToken_clientId_idx" ON clockgrove_auth."oauthAccessToken" USING btree ("clientId");

CREATE INDEX "oauthAccessToken_refreshId_idx" ON clockgrove_auth."oauthAccessToken" USING btree ("refreshId");

CREATE INDEX "oauthAccessToken_sessionId_idx" ON clockgrove_auth."oauthAccessToken" USING btree ("sessionId");

CREATE INDEX "oauthAccessToken_userId_idx" ON clockgrove_auth."oauthAccessToken" USING btree ("userId");

CREATE INDEX "oauthClientResource_clientId_idx" ON clockgrove_auth."oauthClientResource" USING btree ("clientId");

CREATE INDEX "oauthClientResource_resourceId_idx" ON clockgrove_auth."oauthClientResource" USING btree ("resourceId");

CREATE INDEX "oauthClient_userId_idx" ON clockgrove_auth."oauthClient" USING btree ("userId");

CREATE INDEX "oauthConsent_clientId_idx" ON clockgrove_auth."oauthConsent" USING btree ("clientId");

CREATE INDEX "oauthConsent_userId_idx" ON clockgrove_auth."oauthConsent" USING btree ("userId");

CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx" ON clockgrove_auth."oauthRefreshToken" USING btree ("authorizationCodeId");

CREATE INDEX "oauthRefreshToken_clientId_idx" ON clockgrove_auth."oauthRefreshToken" USING btree ("clientId");

CREATE INDEX "oauthRefreshToken_sessionId_idx" ON clockgrove_auth."oauthRefreshToken" USING btree ("sessionId");

CREATE INDEX "oauthRefreshToken_userId_idx" ON clockgrove_auth."oauthRefreshToken" USING btree ("userId");

CREATE INDEX session_user_idx ON clockgrove_auth.session USING btree ("userId");

CREATE INDEX verification_identifier_idx ON clockgrove_auth.verification USING btree (identifier);

CREATE TRIGGER bound_mcp_access BEFORE INSERT ON clockgrove_auth."oauthAccessToken" FOR EACH ROW EXECUTE FUNCTION clockgrove_auth.bound_mcp_credential();

CREATE TRIGGER bound_mcp_client BEFORE INSERT ON clockgrove_auth."oauthClient" FOR EACH ROW EXECUTE FUNCTION clockgrove_auth.bound_mcp_credential();

CREATE TRIGGER bound_mcp_consent BEFORE INSERT ON clockgrove_auth."oauthConsent" FOR EACH ROW EXECUTE FUNCTION clockgrove_auth.bound_mcp_credential();

CREATE TRIGGER bound_mcp_key BEFORE INSERT ON clockgrove_auth.apikey FOR EACH ROW EXECUTE FUNCTION clockgrove_auth.bound_mcp_credential();

CREATE TRIGGER bound_mcp_verification BEFORE INSERT ON clockgrove_auth.verification FOR EACH ROW WHEN ((CURRENT_USER = 'clockgrove_mcp_auth_writer'::name)) EXECUTE FUNCTION clockgrove_auth.bound_mcp_credential();

CREATE TRIGGER revoke_mcp_consent AFTER DELETE ON clockgrove_auth."oauthConsent" FOR EACH ROW EXECUTE FUNCTION clockgrove_auth.revoke_mcp_consent();

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.authority_decisions
    ADD CONSTRAINT authority_decisions_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.inspector_accesses
    ADD CONSTRAINT inspector_accesses_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove.runtime_operator_actions
    ADD CONSTRAINT runtime_operator_actions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES clockgrove.tenants(tenant_id);

ALTER TABLE ONLY clockgrove_auth.account
    ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth.apikey
    ADD CONSTRAINT "apikey_referenceId_fkey" FOREIGN KEY ("referenceId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES clockgrove_auth."oauthClient"("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_refreshId_fkey" FOREIGN KEY ("refreshId") REFERENCES clockgrove_auth."oauthRefreshToken"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES clockgrove_auth.session(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthClientResource"
    ADD CONSTRAINT "oauthClientResource_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES clockgrove_auth."oauthClient"("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthClientResource"
    ADD CONSTRAINT "oauthClientResource_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES clockgrove_auth."oauthResource"(identifier) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthClient"
    ADD CONSTRAINT "oauthClient_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthConsent"
    ADD CONSTRAINT "oauthConsent_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES clockgrove_auth."oauthClient"("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthConsent"
    ADD CONSTRAINT "oauthConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES clockgrove_auth."oauthClient"("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES clockgrove_auth.session(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_auth.session
    ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES clockgrove_auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_management.identity_links
    ADD CONSTRAINT identity_links_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES clockgrove_management.principals(principal_id);

ALTER TABLE ONLY clockgrove_management.workspace_memberships
    ADD CONSTRAINT workspace_memberships_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES clockgrove_management.principals(principal_id);

ALTER TABLE clockgrove.authority_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.inspector_accesses ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.runtime_operator_actions ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON clockgrove.authority_decisions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.inspector_accesses USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY tenant_isolation ON clockgrove.runtime_operator_actions USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));

CREATE POLICY timeline_fork_writer ON clockgrove.timelines AS RESTRICTIVE FOR INSERT WITH CHECK (((kind = 'live'::text) OR ((parent_timeline_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = timelines.tenant_id) AND (decision.outcome = 'allow'::text) AND (decision.world_id = timelines.world_id) AND (decision.timeline_id = timelines.parent_timeline_id) AND COALESCE(((decision.inputs -> 'grants'::text) ? 'runtime:world-author'::text), false) AND (((decision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint))))))));

ALTER TABLE clockgrove_management.identity_links ENABLE ROW LEVEL SECURITY;

CREATE POLICY identity_lookup ON clockgrove_management.identity_links FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND (environment = current_setting('lookup.environment'::text, true)) AND ((subject = current_setting('lookup.subject'::text, true)) OR (external_identity_id = current_setting('lookup.identity'::text, true)))));

CREATE POLICY principal_lookup ON clockgrove_management.principals FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND ((principal_id = current_setting('app.principal_id'::text, true)) OR (EXISTS ( SELECT 1
   FROM clockgrove_management.identity_links link
  WHERE ((link.principal_id = principals.principal_id) AND (link.environment = current_setting('lookup.environment'::text, true)) AND ((link.subject = current_setting('lookup.subject'::text, true)) OR (link.external_identity_id = current_setting('lookup.identity'::text, true)))))))));

ALTER TABLE clockgrove_management.principals ENABLE ROW LEVEL SECURITY;

CREATE POLICY workspace_lookup ON clockgrove_management.workspace_memberships FOR SELECT TO clockgrove_management_reader USING (((revoked_at IS NULL) AND (tenant_id = current_setting('app.tenant_id'::text, true)) AND (principal_id = current_setting('app.principal_id'::text, true))));

ALTER TABLE clockgrove_management.workspace_memberships ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA clockgrove_auth TO clockgrove_auth_verifier;
GRANT USAGE ON SCHEMA clockgrove_auth TO clockgrove_mcp_auth_writer;

GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_management_reader;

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

REVOKE ALL ON FUNCTION clockgrove_auth.bound_mcp_credential() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove_auth.retire_mcp_credentials() FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_auth.retire_mcp_credentials() TO clockgrove_mcp_auth_writer;

REVOKE ALL ON FUNCTION clockgrove_auth.revoke_mcp_consent() FROM PUBLIC;

GRANT SELECT,INSERT ON TABLE clockgrove.authority_decisions TO clockgrove_runtime;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth.apikey TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthAccessToken" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthClient" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthClientAssertion" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthClientResource" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthConsent" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthRefreshToken" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth."oauthResource" TO clockgrove_mcp_auth_writer;

GRANT SELECT ON TABLE clockgrove_auth.session TO clockgrove_auth_verifier;
GRANT SELECT ON TABLE clockgrove_auth.session TO clockgrove_mcp_auth_writer;

GRANT SELECT ON TABLE clockgrove_auth."user" TO clockgrove_auth_verifier;
GRANT SELECT ON TABLE clockgrove_auth."user" TO clockgrove_mcp_auth_writer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE clockgrove_auth.verification TO clockgrove_mcp_auth_writer;

GRANT SELECT ON TABLE clockgrove_management.identity_links TO clockgrove_management_reader;

GRANT SELECT ON TABLE clockgrove_management.principals TO clockgrove_management_reader;

GRANT SELECT ON TABLE clockgrove_management.workspace_memberships TO clockgrove_management_reader;
