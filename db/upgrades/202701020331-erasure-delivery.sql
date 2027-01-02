DROP TRIGGER retire_player_usage ON clockgrove.pending_player_erasures;
CREATE TRIGGER retire_player_usage AFTER INSERT OR UPDATE OF deferred ON clockgrove.pending_player_erasures
  FOR EACH ROW EXECUTE FUNCTION clockgrove.retire_player_usage();
-- A delivery belongs to the first confirmation only. A retry can refresh
-- deferred retirement, but cannot replace or resurrect its destination.
ALTER TABLE clockgrove.pending_player_erasures
  ADD COLUMN delivery_issuer text,
  ADD COLUMN delivery_subject text,
  ADD COLUMN delivery_due timestamptz,
  ADD COLUMN delivery_lease uuid,
  ADD CONSTRAINT erasure_delivery_pair CHECK (
    (delivery_issuer IS NULL) = (delivery_subject IS NULL)
    AND (delivery_issuer IS NULL) = (delivery_due IS NULL));
CREATE INDEX erasure_delivery_due ON clockgrove.pending_player_erasures
  (delivery_due,request_id) WHERE delivery_due IS NOT NULL;

CREATE FUNCTION clockgrove.queue_erasure_delivery() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  pair jsonb := nullif(current_setting('app.erasure_delivery',true),'')::jsonb;
BEGIN
  IF pair IS NULL THEN RETURN NEW; END IF;
  SELECT link.issuer,link.subject INTO NEW.delivery_issuer,NEW.delivery_subject
  FROM clockgrove_management.identity_links link
  JOIN clockgrove_management.principals person USING (principal_id)
  WHERE link.issuer=pair->>'issuer' AND link.subject=pair->>'subject'
    AND link.principal_id=NEW.principal_id
    AND link.revoked_at IS NULL AND person.revoked_at IS NULL
  FOR SHARE OF link,person;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sign in as a player to request erasure.' USING ERRCODE='42501';
  END IF;
  NEW.delivery_due := NEW.started_at;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_erasure_delivery() FROM PUBLIC;
CREATE TRIGGER queue_erasure_delivery BEFORE INSERT ON clockgrove.pending_player_erasures
  FOR EACH ROW EXECUTE FUNCTION clockgrove.queue_erasure_delivery();

-- A lost response retries on the five-minute recovery cadence, as for usage
-- webhooks. Bound retention to one day to allow an overnight app outage.
CREATE FUNCTION clockgrove.lease_erasure_delivery() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  work clockgrove.pending_player_erasures;
  token uuid := gen_random_uuid();
BEGIN
  SELECT * INTO work FROM clockgrove.pending_player_erasures
    WHERE delivery_due <= statement_timestamp()
    ORDER BY delivery_due,request_id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF work.started_at + interval '24 hours' <= statement_timestamp() THEN
    UPDATE clockgrove.pending_player_erasures SET delivery_issuer=NULL,
      delivery_subject=NULL,delivery_due=NULL,delivery_lease=NULL
      WHERE request_id=work.request_id;
    RETURN '{"expired":true}'::jsonb;
  END IF;
  UPDATE clockgrove.pending_player_erasures SET delivery_lease=token,
    delivery_due=least(statement_timestamp()+interval '5 minutes',work.started_at+interval '24 hours')
    WHERE request_id=work.request_id;
  RETURN jsonb_build_object('lease',token,'requestId',work.request_id,
    'worldId',work.world_id,'tenantId',work.tenant_id,
    'issuer',work.delivery_issuer,'subject',work.delivery_subject);
END $$;
REVOKE ALL ON FUNCTION clockgrove.lease_erasure_delivery() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lease_erasure_delivery() TO clockgrove_runtime;

CREATE FUNCTION clockgrove.ack_erasure_delivery(work uuid, token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  UPDATE clockgrove.pending_player_erasures SET delivery_issuer=NULL,
    delivery_subject=NULL,delivery_due=NULL,delivery_lease=NULL
    WHERE request_id=work AND delivery_lease=token AND delivery_due>statement_timestamp();
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.ack_erasure_delivery(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ack_erasure_delivery(uuid,uuid) TO clockgrove_runtime;
