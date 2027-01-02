-- MCP installations, bindings, credentials and admission.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE SCHEMA clockgrove_mcp;

CREATE FUNCTION clockgrove.actor_mcp_admission(t text, w text, tl text, a text, sid text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE s text; result jsonb;
BEGIN
 SELECT session.space_id INTO s FROM clockgrove.conversation_sessions session
 JOIN clockgrove.conversation_participants participant USING(tenant_id,session_id)
 JOIN clockgrove.world_memberships membership ON membership.tenant_id=session.tenant_id
   AND membership.world_id=session.world_id AND membership.timeline_id=session.timeline_id
   AND membership.space_id=session.space_id AND membership.principal_id=participant.principal_id
   AND membership.persona_id=participant.persona_id
 WHERE session.tenant_id=t AND session.world_id=w AND session.timeline_id=tl
   AND session.actor_id=a AND session.session_id=sid AND session.state='active'
   AND participant.principal_id=clockgrove.runtime_principal_id()
   AND clockgrove.membership_in_force(membership)
   AND membership.privacy_ceiling->'allowedCategories' ? 'conversation'
   AND clockgrove.runtime_can_access(t,'conversation');
 IF s IS NULL THEN RAISE EXCEPTION 'MCP actor context unavailable' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object(
   'revision',(SELECT coalesce(sum(revision),0)::text FROM clockgrove.mcp_installations
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl),
   'installations',coalesce(jsonb_agg(jsonb_build_object(
      'tenantId',i.tenant_id,'worldId',i.world_id,'timelineId',i.timeline_id,
      'installationId',i.installation_id,'status',i.status,'snapshot',i.snapshot,
      'reviews',i.reviews,'drifted',i.drifted) ORDER BY i.installation_id),'[]'::jsonb),
   'bindings',coalesce((SELECT jsonb_agg(b.binding||jsonb_build_object(
      'tenantId',b.tenant_id,'worldId',b.world_id,'timelineId',b.timeline_id)
      ORDER BY b.installation_id,b.binding_id)
      FROM clockgrove.mcp_bindings b WHERE b.tenant_id=t AND b.world_id=w
      AND b.timeline_id=tl AND
      ((b.binding->>'scopeType'='tenant' AND b.binding->>'scopeId'=t) OR
       (b.binding->>'scopeType'='world' AND b.binding->>'scopeId'=w) OR
       (b.binding->>'scopeType'='timeline' AND b.binding->>'scopeId'=tl) OR
       (b.binding->>'scopeType'='actor' AND b.binding->>'scopeId'=a) OR
       (b.binding->>'scopeType'='session' AND b.binding->>'scopeId'=sid))),'[]'::jsonb))
 INTO result FROM clockgrove.mcp_installations i
 WHERE i.tenant_id=t AND i.world_id=w AND i.timeline_id=tl;
 RETURN result;
END $$;

CREATE FUNCTION clockgrove.change_mcp_binding(command_bytes bytea, request jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE
 t text := request#>>'{target,tenantId}';
 w text := request#>>'{target,worldId}';
 tl text := request#>>'{target,timelineId}';
 s text := request#>>'{route,spaceId}';
 p text := clockgrove.runtime_principal_id();
 op jsonb := (request#>>'{events,0,payload,operationJson}')::jsonb;
 id text := op->>'installationId';
 binding_key text := op->>'bindingId';
 constraints jsonb := op->'constraints';
 prior clockgrove.mcp_installations%ROWTYPE;
 result jsonb;
 raw_command jsonb := convert_from(command_bytes,'UTF8')::jsonb;
 auth jsonb;
BEGIN
 IF clockgrove.mcp_install_authorized(t,w,tl,s) IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'MCP installation authority required' USING ERRCODE='42501';
 END IF;
 auth:=clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}');
 IF EXISTS (SELECT 1 FROM jsonb_object_keys(request) key WHERE key NOT IN ('commandId','target','expected','attribution','correlationId','authorityDecision','route','events','dispatches','stableResult','projectionDelta'))
   OR raw_command->>'type' IS DISTINCT FROM 'McpBindingChange'
   OR raw_command->'payload' IS DISTINCT FROM request#>'{events,0,payload}'
   OR request#>>'{target,kind}' IS DISTINCT FROM 'world'
   OR request#>>'{target,id}' IS DISTINCT FROM w
   OR request#>>'{attribution,effectiveActorId}' IS DISTINCT FROM auth->>'personaId'
   OR request#>>'{attribution,initiatorId}' IS DISTINCT FROM p
   OR request#>>'{authorityDecision,inputs,personaId}' IS DISTINCT FROM auth->>'personaId'
   OR request#>>'{authorityDecision,inputs,worldMembershipId}' IS DISTINCT FROM auth->>'membershipId'
   OR raw_command->>'commandId' IS DISTINCT FROM request->>'commandId'
   OR raw_command->'target' IS DISTINCT FROM request->'target'
   OR raw_command->'attribution' IS DISTINCT FROM request->'attribution'
   OR raw_command->'expected' IS DISTINCT FROM '{}'::jsonb
   OR request->'expected' IS DISTINCT FROM '{}'::jsonb
   OR request->'projectionDelta' IS DISTINCT FROM 'null'::jsonb
   OR request#>'{authorityDecision,inputs,roles}' IS DISTINCT FROM auth->'roles'
   OR request#>'{authorityDecision,inputs,grants}' IS DISTINCT FROM auth->'grants'
   OR request#>>'{events,0,spaceId}' IS DISTINCT FROM s
   OR request#>>'{events,0,partitionId}' IS DISTINCT FROM request#>>'{route,partitionId}'
   OR request#>>'{events,0,streamId}' IS DISTINCT FROM request#>>'{route,streamId}'
   OR request#>>'{events,0,simulationTime}' IS DISTINCT FROM auth->>'simulationTime'
   OR request#>'{events,0,attribution}' IS DISTINCT FROM (request->'attribution'||jsonb_build_object('authorityDecisionId',request#>>'{authorityDecision,authorityDecisionId}'))
   OR jsonb_array_length(request->'events')<>1 OR request#>>'{events,0,type}' IS DISTINCT FROM 'McpBindingChanged'
   OR request#>>'{events,0,privacyClass}' IS DISTINCT FROM 'operator_evidence'
   OR request#>>'{events,0,principalId}' IS DISTINCT FROM p
   OR request#>>'{attribution,principalId}' IS DISTINCT FROM p
   OR request#>>'{events,0,attribution,principalId}' IS DISTINCT FROM p
   OR request#>>'{attribution,personaId}' IS DISTINCT FROM
      clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}')->>'personaId'
   OR request#>>'{attribution,worldMembershipId}' IS DISTINCT FROM
      clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}')->>'membershipId'
   OR request#>>'{authorityDecision,inputs,principalId}' IS DISTINCT FROM p
   OR request#>>'{authorityDecision,outcome}' IS DISTINCT FROM 'allow'
   OR request->'dispatches' IS DISTINCT FROM '[]'::jsonb
   OR id IS NULL OR binding_key IS NULL THEN
   RAISE EXCEPTION 'Invalid MCP governance request' USING ERRCODE='22023';
 END IF;
 -- This lock also serializes installation review, refresh and revoke against binding commits.
 PERFORM pg_advisory_xact_lock(hashtextextended(t||'/'||w||'/'||tl||'/mcp',0));
 IF EXISTS (SELECT 1 FROM clockgrove.command_receipts WHERE tenant_id=t AND command_id=request->>'commandId') THEN
   RETURN clockgrove.execute_journal(command_bytes,request,NULL);
 END IF;
 IF jsonb_typeof(op) IS DISTINCT FROM 'object' OR octet_length(op::text)>131072
   OR EXISTS(SELECT 1 FROM jsonb_object_keys(op) k WHERE k NOT IN
     ('bindingId','installationId','candidateId','schemaHash','protocolVersion','scopeType','scopeId','effect','enabled','constraints'))
   OR jsonb_typeof(op->'enabled') IS DISTINCT FROM 'boolean'
   OR jsonb_typeof(constraints) IS DISTINCT FROM 'object'
   OR op->>'scopeType' IS NULL OR op->>'scopeType' NOT IN ('tenant','world','timeline','actor','session')
   OR op->>'effect' IS NULL OR op->>'effect' NOT IN ('allow','deny')
   OR op->>'schemaHash' IS NULL OR op->>'schemaHash' !~ '^[a-f0-9]{64}$'
   OR EXISTS(SELECT 1 FROM (VALUES('bindingId'),('installationId'),('candidateId'),('protocolVersion'),('scopeId')) fields(k)
      WHERE jsonb_typeof(op->k) IS DISTINCT FROM 'string' OR octet_length(op->>k) NOT BETWEEN 1 AND 256)
   OR (op->>'scopeType'='tenant' AND op->>'scopeId'<>t)
   OR (op->>'scopeType'='world' AND op->>'scopeId'<>w)
   OR (op->>'scopeType'='timeline' AND op->>'scopeId'<>tl)
   OR EXISTS(SELECT 1 FROM jsonb_object_keys(constraints) k WHERE k NOT IN
     ('inputFields','destinations','callsPerTurn','effectClasses','budgetMicrousd','expiresAt')) THEN
   RAISE EXCEPTION 'Invalid MCP binding policy' USING ERRCODE='22023';
 END IF;
 IF jsonb_typeof(constraints->'callsPerTurn') IS DISTINCT FROM 'number'
   OR (constraints->>'callsPerTurn')::numeric NOT BETWEEN 0 AND 9007199254740991
   OR trunc((constraints->>'callsPerTurn')::numeric)<>(constraints->>'callsPerTurn')::numeric
   OR (constraints ? 'budgetMicrousd' AND
      (jsonb_typeof(constraints->'budgetMicrousd') IS DISTINCT FROM 'number'
       OR (constraints->>'budgetMicrousd')::numeric NOT BETWEEN 0 AND 9007199254740991
       OR trunc((constraints->>'budgetMicrousd')::numeric)<>(constraints->>'budgetMicrousd')::numeric))
   OR jsonb_typeof(constraints->'effectClasses') IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'Invalid MCP binding limits' USING ERRCODE='22023';
 END IF;
 IF jsonb_array_length(constraints->'effectClasses') NOT BETWEEN 1 AND 6
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(constraints->'effectClasses') e
     WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR e#>>'{}' NOT IN
       ('read','world-write','external-write','destructive','network','cost')) THEN
   RAISE EXCEPTION 'Invalid MCP effect constraints' USING ERRCODE='22023';
 END IF;
 IF constraints ? 'inputFields' THEN
   IF jsonb_typeof(constraints->'inputFields') IS DISTINCT FROM 'array' THEN
     RAISE EXCEPTION 'Invalid MCP input constraints' USING ERRCODE='22023';
   END IF;
   IF jsonb_array_length(constraints->'inputFields')>256 OR EXISTS(
     SELECT 1 FROM jsonb_array_elements(constraints->'inputFields') e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR octet_length(e#>>'{}') NOT BETWEEN 1 AND 256) THEN
     RAISE EXCEPTION 'Invalid MCP input constraints' USING ERRCODE='22023';
   END IF;
 END IF;
 IF constraints ? 'destinations' THEN
   IF jsonb_typeof(constraints->'destinations') IS DISTINCT FROM 'array' THEN
     RAISE EXCEPTION 'Invalid MCP destinations' USING ERRCODE='22023';
   END IF;
   IF jsonb_array_length(constraints->'destinations')>256 OR EXISTS(
     SELECT 1 FROM jsonb_array_elements(constraints->'destinations') e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR octet_length(e#>>'{}') NOT BETWEEN 1 AND 4096
        OR e#>>'{}' !~ '^https://' OR e#>>'{}' ~ '[?#@]') THEN
     RAISE EXCEPTION 'Invalid MCP destinations' USING ERRCODE='22023';
   END IF;
 END IF;
 IF constraints ? 'expiresAt' THEN
   IF jsonb_typeof(constraints->'expiresAt') IS DISTINCT FROM 'string'
      OR constraints->>'expiresAt' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
      OR NOT isfinite((constraints->>'expiresAt')::timestamptz) THEN
     RAISE EXCEPTION 'Invalid MCP expiry' USING ERRCODE='22023';
   END IF;
 END IF;
 IF op->'enabled'='true'::jsonb AND op->>'scopeType'='session' AND NOT EXISTS(
   SELECT 1 FROM clockgrove.conversation_sessions session WHERE session.tenant_id=t
     AND session.world_id=w AND session.timeline_id=tl AND session.session_id=op->>'scopeId'
     AND session.state<>'deleted') THEN
   RAISE EXCEPTION 'MCP session scope unavailable' USING ERRCODE='22023';
 END IF;
 SELECT * INTO prior FROM clockgrove.mcp_installations
   WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id FOR UPDATE;
 IF NOT FOUND OR prior.space_id<>s THEN
   RAISE EXCEPTION 'MCP installation unavailable' USING ERRCODE='22023';
 END IF;
 IF op->'enabled'='true'::jsonb THEN
   IF prior.status<>'active' OR op->>'protocolVersion' IS DISTINCT FROM prior.snapshot->>'protocolVersion'
      OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(prior.snapshot->'candidates') c
        WHERE c->>'kind'='tool' AND c->>'id'=op->>'candidateId' AND c->>'schemaHash'=op->>'schemaHash')
      OR (op->>'effect'='allow' AND (
        prior.reviews#>ARRAY[op->>'candidateId','enabled'] IS DISTINCT FROM 'true'::jsonb
        OR prior.reviews#>>ARRAY[op->>'candidateId','schemaHash'] IS DISTINCT FROM op->>'schemaHash'
        OR prior.reviews#>>ARRAY[op->>'candidateId','protocolVersion'] IS DISTINCT FROM op->>'protocolVersion'
        OR op->>'candidateId'=ANY(prior.drifted)
        OR NOT (constraints->'effectClasses' ? (prior.reviews#>>ARRAY[op->>'candidateId','effectClass'])))) THEN
     RAISE EXCEPTION 'MCP binding requires current reviewed tool pin' USING ERRCODE='22023';
   END IF;
 END IF;
 result:=clockgrove.execute_journal(command_bytes,request,NULL);
 INSERT INTO clockgrove.mcp_bindings(tenant_id,world_id,timeline_id,installation_id,binding_id,space_id,binding)
   VALUES(t,w,tl,id,binding_key,s,op)
   ON CONFLICT(tenant_id,world_id,timeline_id,installation_id,binding_id)
   DO UPDATE SET binding=excluded.binding,revision=clockgrove.mcp_bindings.revision+1;
 UPDATE clockgrove.mcp_installations SET revision=revision+1
   WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id;
 RETURN result;
END;
$_$;

CREATE FUNCTION clockgrove.change_mcp_installation(command_bytes bytea, request jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE
 t text := request#>>'{target,tenantId}';
 w text := request#>>'{target,worldId}';
 tl text := request#>>'{target,timelineId}';
 s text := request#>>'{route,spaceId}';
 p text := clockgrove.runtime_principal_id();
 op jsonb := (request#>>'{events,0,payload,operationJson}')::jsonb;
 action text := op->>'action';
 id text := op->>'installationId';
 prior clockgrove.mcp_installations%ROWTYPE;
 snap jsonb;
 candidate jsonb;
 kept jsonb := '{}';
 drift text[] := '{}';
 result jsonb;
 raw_command jsonb := convert_from(command_bytes,'UTF8')::jsonb;
 auth jsonb;
BEGIN
 IF clockgrove.mcp_install_authorized(t,w,tl,s) IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'MCP installation authority required' USING ERRCODE='42501';
 END IF;
 auth:=clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}');
 IF EXISTS (SELECT 1 FROM jsonb_object_keys(request) key WHERE key NOT IN ('commandId','target','expected','attribution','correlationId','authorityDecision','route','events','dispatches','stableResult','projectionDelta'))
   OR raw_command->>'type' IS DISTINCT FROM 'McpInstallationChange'
   OR raw_command->'payload' IS DISTINCT FROM request#>'{events,0,payload}'
   OR request#>>'{target,kind}' IS DISTINCT FROM 'world'
   OR request#>>'{target,id}' IS DISTINCT FROM w
   OR request#>>'{attribution,effectiveActorId}' IS DISTINCT FROM auth->>'personaId'
   OR request#>>'{attribution,initiatorId}' IS DISTINCT FROM p
   OR request#>>'{authorityDecision,inputs,personaId}' IS DISTINCT FROM auth->>'personaId'
   OR request#>>'{authorityDecision,inputs,worldMembershipId}' IS DISTINCT FROM auth->>'membershipId'
   OR raw_command->>'commandId' IS DISTINCT FROM request->>'commandId'
   OR raw_command->'target' IS DISTINCT FROM request->'target'
   OR raw_command->'attribution' IS DISTINCT FROM request->'attribution'
   OR raw_command->'expected' IS DISTINCT FROM '{}'::jsonb
   OR request->'expected' IS DISTINCT FROM '{}'::jsonb
   OR request->'projectionDelta' IS DISTINCT FROM 'null'::jsonb
   OR request#>'{authorityDecision,inputs,roles}' IS DISTINCT FROM auth->'roles'
   OR request#>'{authorityDecision,inputs,grants}' IS DISTINCT FROM auth->'grants'
   OR request#>>'{events,0,spaceId}' IS DISTINCT FROM s
   OR request#>>'{events,0,partitionId}' IS DISTINCT FROM request#>>'{route,partitionId}'
   OR request#>>'{events,0,streamId}' IS DISTINCT FROM request#>>'{route,streamId}'
   OR request#>>'{events,0,simulationTime}' IS DISTINCT FROM auth->>'simulationTime'
   OR request#>'{events,0,attribution}' IS DISTINCT FROM (request->'attribution'||jsonb_build_object('authorityDecisionId',request#>>'{authorityDecision,authorityDecisionId}'))
   OR jsonb_array_length(request->'events')<>1 OR request#>>'{events,0,type}' IS DISTINCT FROM 'McpInstallationChanged'
   OR request#>>'{events,0,privacyClass}' IS DISTINCT FROM 'operator_evidence'
   OR request#>>'{events,0,principalId}' IS DISTINCT FROM p
   OR request#>>'{attribution,principalId}' IS DISTINCT FROM p
   OR request#>>'{events,0,attribution,principalId}' IS DISTINCT FROM p
   OR request#>>'{attribution,personaId}' IS DISTINCT FROM
      clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}')->>'personaId'
   OR request#>>'{attribution,worldMembershipId}' IS DISTINCT FROM
      clockgrove.mcp_install_authority(t,w,tl,s,request#>>'{route,partitionId}')->>'membershipId'
   OR request#>>'{authorityDecision,inputs,principalId}' IS DISTINCT FROM p
   OR request#>>'{authorityDecision,outcome}' IS DISTINCT FROM 'allow'
   OR request->'dispatches' IS DISTINCT FROM '[]'::jsonb
   OR action IS NULL OR action NOT IN ('install','refresh','review','disable','revoke')
   OR id IS NULL THEN
   RAISE EXCEPTION 'Invalid MCP governance request' USING ERRCODE='22023';
 END IF;
 -- Scope-wide serialization also orders idempotent retries before the mutable row is read.
 PERFORM pg_advisory_xact_lock(hashtextextended(t||'/'||w||'/'||tl||'/mcp',0));
 IF EXISTS (SELECT 1 FROM clockgrove.command_receipts WHERE tenant_id=t AND command_id=request->>'commandId') THEN
   RETURN clockgrove.execute_journal(command_bytes,request,NULL);
 END IF;
 SELECT * INTO prior FROM clockgrove.mcp_installations
   WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id FOR UPDATE;
 IF action='install' THEN
   IF FOUND THEN RAISE EXCEPTION 'MCP installation already exists' USING ERRCODE='23505'; END IF;
   IF op->>'url' IS NULL OR op->>'url' !~ '^https://' OR op->>'url' ~ '[?#@]' THEN
     RAISE EXCEPTION 'MCP URL must be credential-free HTTPS' USING ERRCODE='22023';
   END IF;
 ELSIF NOT FOUND OR prior.space_id<>s THEN
   RAISE EXCEPTION 'MCP installation unavailable' USING ERRCODE='22023';
 ELSIF prior.status='revoked' THEN
   RAISE EXCEPTION 'MCP installation revoked' USING ERRCODE='22023';
 END IF;
 IF action IN ('install','refresh') THEN
   snap:=op->'snapshot';
   IF jsonb_typeof(snap->'candidates') IS DISTINCT FROM 'array'
     OR jsonb_array_length(snap->'candidates')>256
     OR jsonb_typeof(snap->'protocolVersion') IS DISTINCT FROM 'string'
     OR jsonb_typeof(snap->'serverIdentity') IS DISTINCT FROM 'object'
     OR jsonb_typeof(snap->'protocolMetadata') IS DISTINCT FROM 'object' THEN
     RAISE EXCEPTION 'Invalid MCP discovery' USING ERRCODE='22023';
   END IF;
   IF (SELECT count(*) FROM jsonb_array_elements(snap->'candidates')) <>
      (SELECT count(DISTINCT (c->>'kind',c->>'id')) FROM jsonb_array_elements(snap->'candidates') c) THEN
     RAISE EXCEPTION 'Duplicate MCP candidate' USING ERRCODE='22023';
   END IF;
   FOR candidate IN SELECT value FROM jsonb_array_elements(snap->'candidates') LOOP
     IF candidate->>'kind' IS NULL OR candidate->>'schemaHash' IS NULL OR candidate->>'kind' NOT IN ('tool','resource','prompt') OR candidate->>'id' IS NULL
       OR candidate->>'schemaHash' !~ '^[a-f0-9]{64}$'
       OR candidate->'enabled' IS DISTINCT FROM 'false'::jsonb
       OR candidate->>'effectClass' IS DISTINCT FROM 'external-write'
       OR jsonb_typeof(candidate->'schema') IS DISTINCT FROM 'object' THEN
       RAISE EXCEPTION 'Invalid MCP candidate' USING ERRCODE='22023';
     END IF;
     IF action='refresh' AND candidate->>'kind'='tool' AND (candidate->>'id'=ANY(prior.drifted)
       OR snap->>'protocolVersion' IS DISTINCT FROM prior.snapshot->>'protocolVersion'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(prior.snapshot->'candidates') old WHERE old->>'kind'='tool'
         AND old->>'id'=candidate->>'id' AND (old->>'schemaHash' IS DISTINCT FROM candidate->>'schemaHash'
           OR old->'schema' IS DISTINCT FROM candidate->'schema'))) THEN
       drift:=array_append(drift,candidate->>'id');
     END IF;
     IF action='refresh' AND snap->>'protocolVersion'=prior.snapshot->>'protocolVersion'
        AND candidate->>'kind'='tool'
        AND prior.reviews#>>ARRAY[candidate->>'id','schemaHash']=candidate->>'schemaHash'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(prior.snapshot->'candidates') old
          WHERE old->>'kind'='tool' AND old->>'id'=candidate->>'id' AND old->'schema'=candidate->'schema') THEN
       kept:=kept||jsonb_build_object(candidate->>'id',prior.reviews->(candidate->>'id'));
     END IF;
   END LOOP;
 ELSIF action='review' THEN
   IF op->>'effectClass' IS NULL OR op->>'effectClass' NOT IN ('read','world-write','external-write','destructive','network','cost')
      OR jsonb_typeof(op->'enabled') IS DISTINCT FROM 'boolean'
      OR op->>'protocolVersion' IS DISTINCT FROM prior.snapshot->>'protocolVersion'
      OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(prior.snapshot->'candidates') c
        WHERE c->>'kind'='tool' AND c->>'id'=op->>'candidateId' AND c->>'schemaHash'=op->>'schemaHash') THEN
     RAISE EXCEPTION 'MCP review must match current tool pin' USING ERRCODE='22023';
   END IF;
 END IF;
 result:=clockgrove.execute_journal(command_bytes,request,NULL);
 IF action='install' THEN
   INSERT INTO clockgrove.mcp_installations(tenant_id,world_id,timeline_id,installation_id,space_id,owner_principal_id,url,status,snapshot)
     VALUES(t,w,tl,id,s,p,op->>'url','active',snap);
 ELSIF action='refresh' THEN
   UPDATE clockgrove.mcp_installations SET snapshot=snap,reviews=kept,drifted=drift,revision=revision+1
     WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id;
 ELSIF action='review' THEN
   UPDATE clockgrove.mcp_installations SET reviews=reviews||jsonb_build_object(op->>'candidateId',
     jsonb_build_object('schemaHash',op->>'schemaHash','protocolVersion',op->>'protocolVersion',
       'effectClass',op->>'effectClass','enabled',op->'enabled','reviewer',p)),
       drifted=array_remove(drifted,op->>'candidateId'),revision=revision+1
     WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id;
 ELSE
   UPDATE clockgrove.mcp_installations SET status=CASE WHEN action='revoke' THEN 'revoked' ELSE 'disabled' END,
     reviews='{}',revision=revision+1 WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND installation_id=id;
 END IF;
 RETURN result;
END;
$_$;

CREATE FUNCTION clockgrove.mcp_actor_revision_targets(t text, w text, tl text, s text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
 IF clockgrove.mcp_install_authorized(t,w,tl,s) IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'MCP installation authority required' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object(
   'revision',(SELECT coalesce(sum(revision),0)::text FROM clockgrove.mcp_installations
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl),
   'actorIds',(SELECT coalesce(jsonb_agg(actor_id ORDER BY actor_id),'[]'::jsonb)
      FROM (SELECT DISTINCT actor_id FROM clockgrove.conversation_sessions
        WHERE tenant_id=t AND world_id=w AND timeline_id=tl
          AND state='active') actors));
END $$;

CREATE FUNCTION clockgrove.mcp_install_authority(t text, w text, tl text, s text, part text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
 SELECT jsonb_build_object('membershipId',m.membership_id,'personaId',m.persona_id,
   'roles',m.roles,'grants',CASE WHEN 'owner'=ANY(m.roles) AND NOT ('runtime:mcp-install'=ANY(m.grants))
      THEN array_append(m.grants,'runtime:mcp-install') ELSE m.grants END,
   'simulationTime',coalesce(state.simulation_time,0)::text)
 FROM clockgrove.world_memberships m
 LEFT JOIN clockgrove.partition_states state ON state.tenant_id=t AND state.world_id=w
   AND state.timeline_id=tl AND state.partition_id=part AND state.space_id=s
 WHERE clockgrove.mcp_install_authorized(t,w,tl,s) AND m.tenant_id=t AND m.world_id=w
   AND m.timeline_id=tl AND m.space_id=s AND m.principal_id=clockgrove.runtime_principal_id()
   AND clockgrove.membership_in_force(m)
$$;

CREATE FUNCTION clockgrove.mcp_install_authorized(t text, w text, tl text, s text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
 SELECT clockgrove.runtime_can_access(t,'operator_evidence')
   AND EXISTS (SELECT 1 FROM clockgrove.world_memberships m
     JOIN clockgrove.worlds world USING(tenant_id,world_id)
     WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
       AND m.principal_id=clockgrove.runtime_principal_id()
       AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles))
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
       AND world.lifecycle_status='ready'
       AND ('runtime:mcp-install'=ANY(m.grants) OR 'owner'=ANY(m.roles)))
$$;

-- A decision is scoped to a single preview installation owner. Digests identify the declared
-- installation and (when present) command without retaining operator input or provider data.
CREATE TABLE clockgrove.preview_installation_denials (
    receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    installation_digest bytea NOT NULL CHECK (octet_length(installation_digest) = 32),
    operation_digest bytea CHECK (octet_length(operation_digest) = 32),
    decision text NOT NULL DEFAULT 'preview_credential_denied' CHECK (decision = 'preview_credential_denied'),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
CREATE INDEX preview_installation_denials_scope ON clockgrove.preview_installation_denials
    (tenant_id, world_id, timeline_id, space_id, principal_id, decided_at DESC, receipt_id DESC);
CREATE INDEX preview_installation_denials_age ON clockgrove.preview_installation_denials (decided_at, receipt_id);
ALTER TABLE clockgrove.preview_installation_denials ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.preview_installation_denials FORCE ROW LEVEL SECURITY;
CREATE POLICY installation_denial_owner ON clockgrove.preview_installation_denials FOR SELECT
USING (tenant_id = clockgrove.runtime_tenant_id() AND principal_id = clockgrove.runtime_principal_id()
    AND decided_at > statement_timestamp() - interval '90 days'
    AND clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));
GRANT SELECT ON clockgrove.preview_installation_denials TO clockgrove_runtime;

-- Called only by the authorized installation owner and privileged canonical write admission.
CREATE FUNCTION clockgrove.record_preview_installation_denial(w text, tl text, s text, installation text, operation text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  p text := clockgrove.runtime_principal_id();
BEGIN
  -- Both callers share the rolling receipt bound, including concurrent turn reservations.
  PERFORM pg_advisory_xact_lock(hashtextextended(t||'/'||w||'/'||tl||'/'||s||'/'||p||'/preview-credential-denial',0));
  PERFORM clockgrove.record_inspector_access(w,tl,s,NULL,'deny','preview_credential_denied','installation-credential',NULL);
  INSERT INTO clockgrove.preview_installation_denials
    (tenant_id,world_id,timeline_id,space_id,principal_id,installation_digest,operation_digest)
    VALUES (t,w,tl,s,p,sha256(convert_to(installation,'UTF8')),sha256(convert_to(operation,'UTF8')));
  DELETE FROM clockgrove.preview_installation_denials WHERE receipt_id IN (
    SELECT receipt_id FROM clockgrove.preview_installation_denials
      WHERE (tenant_id,world_id,timeline_id,space_id,principal_id) = (t,w,tl,s,p)
      ORDER BY decided_at DESC, receipt_id DESC OFFSET 300
  );
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.record_preview_installation_denial(text,text,text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.authorize_installation_credential(w text, tl text, s text, part text, installation text, operation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  p text := clockgrove.runtime_principal_id();
  timeline_kind text;
BEGIN
  SELECT kind INTO timeline_kind FROM clockgrove.timelines
    WHERE (tenant_id, world_id, timeline_id) = (t, w, tl)
      AND clockgrove.mcp_install_authority(t,w,tl,s,part) IS NOT NULL;
  IF NOT FOUND THEN RETURN 'unauthorized'; END IF;
  IF timeline_kind = 'live' THEN RETURN 'live'; END IF;

  -- Serializing the exact membership keeps the per-scope rolling window bounded on concurrent opens.
  PERFORM 1 FROM clockgrove.world_memberships
    WHERE (tenant_id,world_id,timeline_id,space_id,principal_id) = (t,w,tl,s,p)
      AND clockgrove.membership_in_force(world_memberships)
    FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT clockgrove.mcp_install_authorized(t,w,tl,s) THEN RETURN 'unauthorized'; END IF;
  PERFORM clockgrove.record_preview_installation_denial(w,tl,s,installation,operation);
  RETURN 'preview';
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.authorize_installation_credential(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.authorize_installation_credential(text,text,text,text,text,text) TO clockgrove_runtime;

-- An idle preview may outlive its diagnostic window. Snapshot maintenance takes a bounded batch.
CREATE FUNCTION clockgrove.expire_preview_installation_denials()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.preview_installation_denials WHERE receipt_id IN (
    SELECT receipt_id FROM clockgrove.preview_installation_denials
      WHERE decided_at <= statement_timestamp() - interval '90 days'
      ORDER BY decided_at, receipt_id LIMIT 100 FOR UPDATE SKIP LOCKED
  );
$$;
REVOKE ALL ON FUNCTION clockgrove.expire_preview_installation_denials() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expire_preview_installation_denials() TO clockgrove_runtime;

CREATE FUNCTION clockgrove.reserve_world_mcp_request(p_phase text, p_work_units integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  principal text := clockgrove.runtime_principal_id();
  minute_start timestamptz;
  admitted boolean;
BEGIN
  IF principal IS NULL OR p_phase IS NULL OR p_work_units IS NULL
    OR NOT ((p_phase = 'exchange' AND p_work_units = 1)
      OR (p_phase = 'body' AND p_work_units BETWEEN 0 AND 32))
    OR NOT EXISTS (SELECT 1 FROM clockgrove_management.principals
      WHERE principal_id = principal AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'MCP reservation requires an active principal and bounded work' USING ERRCODE = '42501';
  END IF;
  -- Create once, then lock before sampling database time: a waiter cannot reset a newer
  -- window using a timestamp captured before its lock was granted.
  INSERT INTO clockgrove.world_mcp_budgets (principal_id, window_start, calls, work_units)
    VALUES (principal, date_trunc('minute', clock_timestamp()), 0, 0)
    ON CONFLICT (principal_id) DO NOTHING;
  PERFORM 1 FROM clockgrove.world_mcp_budgets WHERE principal_id = principal FOR UPDATE;
  minute_start := date_trunc('minute', clock_timestamp());
  -- Decision: 60 exchanges and 240 input-work units per database minute. These engineering
  -- bounds cap local request work without inventing a dollar price for non-billable tools.
  UPDATE clockgrove.world_mcp_budgets AS budget SET
      window_start = CASE WHEN budget.window_start < minute_start THEN minute_start ELSE budget.window_start END,
      calls = (CASE WHEN budget.window_start < minute_start THEN 0 ELSE budget.calls END)
        + CASE WHEN p_phase = 'exchange' THEN 1 ELSE 0 END,
      work_units = CASE WHEN budget.window_start < minute_start THEN p_work_units ELSE budget.work_units + p_work_units END
    WHERE budget.principal_id = principal AND (budget.window_start < minute_start
      OR ((p_phase = 'body' OR budget.calls < 60) AND budget.work_units + p_work_units <= 240))
    RETURNING true INTO admitted;
  RETURN coalesce(admitted, false);
END;
$$;

CREATE FUNCTION clockgrove_mcp.guard_credential() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 OR NEW.state NOT IN ('pending', 'active') OR NEW.revocation_requested THEN
      RAISE EXCEPTION 'credential transition refused' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (NEW.reference, NEW.tenant_id, NEW.world_id, NEW.timeline_id,
        NEW.installation_id, NEW.owner_principal_id, NEW.created_at)
       IS DISTINCT FROM
       (OLD.reference, OLD.tenant_id, OLD.world_id, OLD.timeline_id,
        OLD.installation_id, OLD.owner_principal_id, OLD.created_at)
      OR OLD.state = 'revoked'
      OR (OLD.revocation_requested AND NOT NEW.revocation_requested) THEN
      RAISE EXCEPTION 'credential transition refused' USING ERRCODE = '23514';
    END IF;
    -- A fence does not change authenticated envelope bytes, state or revision (vault AAD).
    IF NEW.envelope = OLD.envelope AND NEW.revision = OLD.revision AND NEW.state = OLD.state
       AND NEW.revocation_requested THEN
      RETURN NEW;
    END IF;
    IF NEW.revision <> OLD.revision + 1
      OR (OLD.revocation_requested AND NEW.state <> 'revoked')
      OR (NEW.revocation_requested AND NEW.state <> 'revoked') THEN
      RAISE EXCEPTION 'credential transition refused' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;

CREATE TABLE clockgrove.mcp_bindings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    installation_id text NOT NULL,
    binding_id text NOT NULL,
    space_id text NOT NULL,
    binding jsonb NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    CONSTRAINT mcp_bindings_binding_check CHECK (((jsonb_typeof(binding) = 'object'::text) AND (octet_length((binding)::text) <= 131072))),
    CONSTRAINT mcp_bindings_binding_id_check CHECK (((octet_length(binding_id) >= 1) AND (octet_length(binding_id) <= 256))),
    CONSTRAINT mcp_bindings_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY clockgrove.mcp_bindings FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.mcp_installations (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    installation_id text NOT NULL,
    space_id text NOT NULL,
    owner_principal_id text NOT NULL,
    url text NOT NULL,
    status text NOT NULL,
    snapshot jsonb NOT NULL,
    reviews jsonb DEFAULT '{}'::jsonb NOT NULL,
    drifted text[] DEFAULT '{}'::text[] NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    CONSTRAINT mcp_installations_installation_id_check CHECK (((octet_length(installation_id) >= 1) AND (octet_length(installation_id) <= 256))),
    CONSTRAINT mcp_installations_reviews_check CHECK (((jsonb_typeof(reviews) = 'object'::text) AND (octet_length((reviews)::text) <= 131072))),
    CONSTRAINT mcp_installations_revision_check CHECK ((revision > 0)),
    CONSTRAINT mcp_installations_snapshot_check CHECK (((jsonb_typeof(snapshot) = 'object'::text) AND (octet_length((snapshot)::text) <= 8388608))),
    CONSTRAINT mcp_installations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text, 'revoked'::text]))),
    CONSTRAINT mcp_installations_url_check CHECK (((octet_length(url) >= 1) AND (octet_length(url) <= 4096)))
);

ALTER TABLE ONLY clockgrove.mcp_installations FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.mcp_read_admissions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    effect_id text NOT NULL,
    turn_id text NOT NULL,
    installation_id text NOT NULL,
    identity jsonb NOT NULL,
    reserved_time_ms bigint NOT NULL,
    reserved_output_bytes bigint NOT NULL,
    admitted boolean NOT NULL,
    CONSTRAINT mcp_read_admissions_identity_check CHECK (((jsonb_typeof(identity) = 'object'::text) AND (octet_length((identity)::text) <= 32768))),
    CONSTRAINT mcp_read_admissions_reserved_output_bytes_check CHECK (((reserved_output_bytes >= 1) AND (reserved_output_bytes <= 65536))),
    CONSTRAINT mcp_read_admissions_reserved_time_ms_check CHECK (((reserved_time_ms >= 1) AND (reserved_time_ms <= '9007199254740991'::bigint)))
);

ALTER TABLE ONLY clockgrove.mcp_read_admissions FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.mcp_read_retry_refusals (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    effect_id text NOT NULL,
    retry_hash text NOT NULL,
    presented_arguments_hash text NOT NULL,
    outcome_code text NOT NULL,
    CONSTRAINT mcp_read_retry_refusals_outcome_code_check CHECK ((outcome_code = ANY (ARRAY['arguments_changed'::text, 'retry_conflict'::text]))),
    CONSTRAINT mcp_read_retry_refusals_presented_arguments_hash_check CHECK ((presented_arguments_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT mcp_read_retry_refusals_retry_hash_check CHECK ((retry_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY clockgrove.mcp_read_retry_refusals FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.mcp_read_switches (
    scope text NOT NULL,
    tenant_id text DEFAULT ''::text NOT NULL,
    world_id text DEFAULT ''::text NOT NULL,
    timeline_id text DEFAULT ''::text NOT NULL,
    installation_id text DEFAULT ''::text NOT NULL,
    disabled boolean NOT NULL,
    CONSTRAINT mcp_read_switches_check CHECK ((((scope = 'global'::text) AND (tenant_id = ''::text) AND (world_id = ''::text) AND (timeline_id = ''::text) AND (installation_id = ''::text)) OR ((scope = 'world'::text) AND (tenant_id <> ''::text) AND (world_id <> ''::text) AND (timeline_id = ''::text) AND (installation_id = ''::text)) OR ((scope = 'installation'::text) AND (tenant_id <> ''::text) AND (world_id <> ''::text) AND (timeline_id <> ''::text) AND (installation_id <> ''::text)))),
    CONSTRAINT mcp_read_switches_scope_check CHECK ((scope = ANY (ARRAY['global'::text, 'world'::text, 'installation'::text])))
);

ALTER TABLE ONLY clockgrove.mcp_read_switches FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.mcp_read_turn_budgets (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    turn_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    session_id text,
    policy jsonb NOT NULL,
    calls integer DEFAULT 0 NOT NULL,
    reserved_microusd bigint DEFAULT 0 NOT NULL,
    reserved_time_ms bigint DEFAULT 0 NOT NULL,
    reserved_output_bytes bigint DEFAULT 0 NOT NULL,
    CONSTRAINT mcp_read_turn_budgets_calls_check CHECK ((calls >= 0)),
    CONSTRAINT mcp_read_turn_budgets_policy_check CHECK (((jsonb_typeof(policy) = 'object'::text) AND (octet_length((policy)::text) <= 4096))),
    CONSTRAINT mcp_read_turn_budgets_reserved_microusd_check CHECK (((reserved_microusd >= 0) AND (reserved_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT mcp_read_turn_budgets_reserved_output_bytes_check CHECK (((reserved_output_bytes >= 0) AND (reserved_output_bytes <= '9007199254740991'::bigint))),
    CONSTRAINT mcp_read_turn_budgets_reserved_time_ms_check CHECK (((reserved_time_ms >= 0) AND (reserved_time_ms <= '9007199254740991'::bigint))),
    CONSTRAINT mcp_read_turn_budgets_turn_id_check CHECK (((octet_length(turn_id) >= 1) AND (octet_length(turn_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.mcp_read_turn_budgets FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.world_mcp_budgets (
    principal_id text NOT NULL,
    window_start timestamp with time zone NOT NULL,
    calls integer NOT NULL,
    work_units integer NOT NULL,
    CONSTRAINT world_mcp_budgets_calls_check CHECK (((calls >= 0) AND (calls <= 60))),
    CONSTRAINT world_mcp_budgets_work_units_check CHECK (((work_units >= 0) AND (work_units <= 240)))
);

ALTER TABLE ONLY clockgrove.world_mcp_budgets FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove_mcp.credentials (
    reference uuid NOT NULL,
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    installation_id text NOT NULL,
    owner_principal_id text NOT NULL,
    revision bigint NOT NULL,
    state text NOT NULL,
    revocation_requested boolean DEFAULT false NOT NULL,
    envelope jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT credentials_check CHECK ((((envelope ->> 'state'::text) = state) AND (((envelope ->> 'revision'::text))::bigint = revision))),
    CONSTRAINT credentials_check1 CHECK (((state <> 'revoked'::text) OR (revocation_requested AND ((envelope -> 'ciphertext'::text) = '[]'::jsonb) AND ((envelope -> 'wrappedKey'::text) = '[]'::jsonb)))),
    CONSTRAINT credentials_envelope_check CHECK ((jsonb_typeof(envelope) = 'object'::text)),
    CONSTRAINT credentials_revision_check CHECK (((revision > 0) AND (revision <= '9007199254740991'::bigint))),
    CONSTRAINT credentials_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'active'::text, 'blocked'::text, 'revoked'::text])))
);

ALTER TABLE ONLY clockgrove_mcp.credentials FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.mcp_bindings
    ADD CONSTRAINT mcp_bindings_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, installation_id, binding_id);

ALTER TABLE ONLY clockgrove.mcp_installations
    ADD CONSTRAINT mcp_installations_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, installation_id);

ALTER TABLE ONLY clockgrove.mcp_read_admissions
    ADD CONSTRAINT mcp_read_admissions_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.mcp_read_retry_refusals
    ADD CONSTRAINT mcp_read_retry_refusals_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, effect_id, retry_hash);

ALTER TABLE ONLY clockgrove.mcp_read_switches
    ADD CONSTRAINT mcp_read_switches_pkey PRIMARY KEY (scope, tenant_id, world_id, timeline_id, installation_id);

ALTER TABLE ONLY clockgrove.mcp_read_turn_budgets
    ADD CONSTRAINT mcp_read_turn_budgets_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, turn_id);

ALTER TABLE ONLY clockgrove.world_mcp_budgets
    ADD CONSTRAINT world_mcp_budgets_pkey PRIMARY KEY (principal_id);

ALTER TABLE ONLY clockgrove_mcp.credentials
    ADD CONSTRAINT credentials_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, installation_id, owner_principal_id, reference);

CREATE TRIGGER mcp_bindings_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_bindings FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_installations_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_installations FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_admission_immutable BEFORE UPDATE ON clockgrove.mcp_read_admissions FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_admissions_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_read_admissions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_retry_refusals_immutable BEFORE UPDATE ON clockgrove.mcp_read_retry_refusals FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_retry_refusals_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_read_retry_refusals FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_switches_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_read_switches FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER mcp_read_turn_budgets_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.mcp_read_turn_budgets FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER guard_credential BEFORE INSERT OR UPDATE ON clockgrove_mcp.credentials FOR EACH ROW EXECUTE FUNCTION clockgrove_mcp.guard_credential();

ALTER TABLE ONLY clockgrove.mcp_bindings
    ADD CONSTRAINT mcp_bindings_tenant_id_world_id_timeline_id_installation_i_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, installation_id) REFERENCES clockgrove.mcp_installations(tenant_id, world_id, timeline_id, installation_id);

ALTER TABLE ONLY clockgrove.mcp_installations
    ADD CONSTRAINT mcp_installations_tenant_id_owner_principal_id_fkey FOREIGN KEY (tenant_id, owner_principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.mcp_installations
    ADD CONSTRAINT mcp_installations_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.mcp_read_admissions
    ADD CONSTRAINT mcp_read_admissions_tenant_id_world_id_timeline_id_effect__fkey FOREIGN KEY (tenant_id, world_id, timeline_id, effect_id) REFERENCES clockgrove.effect_intents(tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.mcp_read_admissions
    ADD CONSTRAINT mcp_read_admissions_tenant_id_world_id_timeline_id_turn_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, turn_id) REFERENCES clockgrove.mcp_read_turn_budgets(tenant_id, world_id, timeline_id, turn_id);

ALTER TABLE ONLY clockgrove.mcp_read_retry_refusals
    ADD CONSTRAINT mcp_read_retry_refusals_tenant_id_world_id_timeline_id_eff_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, effect_id) REFERENCES clockgrove.mcp_read_admissions(tenant_id, world_id, timeline_id, effect_id);

ALTER TABLE ONLY clockgrove.mcp_read_turn_budgets
    ADD CONSTRAINT mcp_read_turn_budgets_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.mcp_read_turn_budgets
    ADD CONSTRAINT mcp_read_turn_budgets_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.world_mcp_budgets
    ADD CONSTRAINT world_mcp_budgets_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES clockgrove_management.principals(principal_id) ON DELETE CASCADE;

ALTER TABLE ONLY clockgrove_mcp.credentials
    ADD CONSTRAINT credentials_tenant_id_owner_principal_id_fkey FOREIGN KEY (tenant_id, owner_principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove_mcp.credentials
    ADD CONSTRAINT credentials_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

CREATE POLICY binding_operator ON clockgrove.mcp_bindings FOR SELECT USING (clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));

CREATE POLICY effect_approval_operator ON clockgrove.effect_approvals FOR SELECT USING (clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));

CREATE POLICY effect_intent_operator ON clockgrove.effect_intents FOR SELECT USING (clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));

CREATE POLICY effect_resolution_operator ON clockgrove.effect_resolutions FOR SELECT USING (clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));

CREATE POLICY installation_operator ON clockgrove.mcp_installations FOR SELECT USING (clockgrove.mcp_install_authorized(tenant_id, world_id, timeline_id, space_id));

ALTER TABLE clockgrove.mcp_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.mcp_installations ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.mcp_read_admissions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.mcp_read_retry_refusals ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.mcp_read_switches ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.mcp_read_turn_budgets ENABLE ROW LEVEL SECURITY;

CREATE POLICY principal_isolation ON clockgrove.world_mcp_budgets USING ((principal_id = clockgrove.runtime_principal_id())) WITH CHECK ((principal_id = clockgrove.runtime_principal_id()));

ALTER TABLE clockgrove.world_mcp_budgets ENABLE ROW LEVEL SECURITY;

CREATE POLICY credential_scope ON clockgrove_mcp.credentials TO clockgrove_mcp_secrets USING (((tenant_id = current_setting('mcp.tenant_id'::text, true)) AND (world_id = current_setting('mcp.world_id'::text, true)) AND (timeline_id = current_setting('mcp.timeline_id'::text, true)) AND (installation_id = current_setting('mcp.installation_id'::text, true)) AND (owner_principal_id = current_setting('mcp.owner_principal_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('mcp.tenant_id'::text, true)) AND (world_id = current_setting('mcp.world_id'::text, true)) AND (timeline_id = current_setting('mcp.timeline_id'::text, true)) AND (installation_id = current_setting('mcp.installation_id'::text, true)) AND (owner_principal_id = current_setting('mcp.owner_principal_id'::text, true))));

ALTER TABLE clockgrove_mcp.credentials ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA clockgrove_mcp TO clockgrove_mcp_secrets;

REVOKE ALL ON FUNCTION clockgrove.actor_mcp_admission(t text, w text, tl text, a text, sid text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_mcp_admission(t text, w text, tl text, a text, sid text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.change_mcp_binding(command_bytes bytea, request jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.change_mcp_binding(command_bytes bytea, request jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.change_mcp_installation(command_bytes bytea, request jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.change_mcp_installation(command_bytes bytea, request jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.mcp_actor_revision_targets(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.mcp_actor_revision_targets(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.mcp_install_authority(t text, w text, tl text, s text, part text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.mcp_install_authority(t text, w text, tl text, s text, part text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.mcp_install_authorized(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.mcp_install_authorized(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.reserve_world_mcp_request(p_phase text, p_work_units integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.reserve_world_mcp_request(p_phase text, p_work_units integer) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove_mcp.guard_credential() FROM PUBLIC;

GRANT SELECT ON TABLE clockgrove.mcp_bindings TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.mcp_installations TO clockgrove_runtime;

GRANT SELECT,INSERT,UPDATE ON TABLE clockgrove_mcp.credentials TO clockgrove_mcp_secrets;

--
--
