-- Erases the words of every ask of an attempt.
CREATE OR REPLACE FUNCTION clockgrove.forget_attempt_words() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  root text := regexp_replace(OLD.act_id, '(:again){0,2}(:act)?$', '');
BEGIN
  DELETE FROM clockgrove.player_attempt_words a
    WHERE (a.tenant_id, a.world_id, a.timeline_id, a.principal_id) =
          (OLD.tenant_id, OLD.world_id, OLD.timeline_id, OLD.principal_id)
      AND a.command_id IN (OLD.act_id, root, root||':again', root||':again:again');
  RETURN NULL;
END $$;
