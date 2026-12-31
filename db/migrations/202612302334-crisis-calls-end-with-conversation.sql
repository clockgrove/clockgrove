-- The crisis judge's calls are counted under a name of their own, and still go with their conversation.
CREATE OR REPLACE FUNCTION clockgrove.purge_deleted_session_judgements() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('moderation-session:'||NEW.tenant_id||':'||NEW.session_id,0));
  PERFORM set_config('clockgrove.moderation_retention', 'purge', true);
  DELETE FROM clockgrove.moderation_shadow q
   WHERE q.tenant_id=NEW.tenant_id AND q.session_id=NEW.session_id
     AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
       WHERE mc.tenant_id=q.tenant_id AND mc.session_id=q.session_id AND mc.message_id=q.message_id
         AND mc.evidence_shredded_at IS NULL);
  DELETE FROM clockgrove.feature_model_calls c
   WHERE c.tenant_id=NEW.tenant_id AND c.session_id=NEW.session_id AND c.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral');
  DELETE FROM clockgrove.actor_reply_shadow r WHERE r.tenant_id=NEW.tenant_id AND r.session_id=NEW.session_id;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN NULL;
END $$;

DROP INDEX clockgrove.feature_model_calls_moderation_session;
CREATE INDEX feature_model_calls_moderation_session ON clockgrove.feature_model_calls (tenant_id, session_id)
    WHERE evidence->>'feature' IN ('moderation-shadow', 'crisis-referral');

DROP TRIGGER feature_model_calls_moderation_session_check ON clockgrove.feature_model_calls;
CREATE TRIGGER feature_model_calls_moderation_session_check AFTER INSERT ON clockgrove.feature_model_calls
    FOR EACH ROW WHEN (NEW.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral'))
    EXECUTE FUNCTION clockgrove.check_moderation_call_session();
DROP TRIGGER feature_model_calls_no_delete ON clockgrove.feature_model_calls;
CREATE TRIGGER feature_model_calls_no_delete BEFORE DELETE ON clockgrove.feature_model_calls
    FOR EACH ROW WHEN ((OLD.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral')) IS NOT TRUE
                       OR current_setting('clockgrove.moderation_retention', true) IS DISTINCT FROM 'purge')
    EXECUTE FUNCTION clockgrove.reject_journal_mutation();
