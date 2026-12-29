
-- A ruling is permanent. Only the player's private account of the attempt needs its wording.
CREATE TABLE clockgrove.player_attempt_words (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  command_id text NOT NULL,
  words text NOT NULL,
  PRIMARY KEY (tenant_id, command_id),
  FOREIGN KEY (tenant_id, command_id) REFERENCES clockgrove.authority_decisions(tenant_id, command_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE clockgrove.player_attempt_words ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_attempt_words FORCE ROW LEVEL SECURITY;
CREATE POLICY own_attempt_words ON clockgrove.player_attempt_words FOR SELECT
  USING (clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,principal_id));
GRANT SELECT ON clockgrove.player_attempt_words TO clockgrove_runtime;

-- Both single and batched decisions pass here before they become immutable.
CREATE FUNCTION clockgrove.separate_attempt_words() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.player_attempt_words
    (tenant_id, world_id, timeline_id, principal_id, command_id, words)
    VALUES (NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.inputs->>'principalId',
            NEW.command_id, NEW.inputs#>>'{referee,action}');
  NEW.inputs := NEW.inputs #- '{referee,action}';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.separate_attempt_words() FROM PUBLIC;
CREATE TRIGGER separate_attempt_words BEFORE INSERT ON clockgrove.authority_decisions
  FOR EACH ROW WHEN (NEW.inputs#>>'{referee,action}' IS NOT NULL)
  EXECUTE FUNCTION clockgrove.separate_attempt_words();

-- A choice can leave a receipt under its own id or that of the act it chose.
CREATE FUNCTION clockgrove.forget_attempt_words() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.player_attempt_words a
    WHERE (a.tenant_id, a.world_id, a.timeline_id, a.principal_id) =
          (OLD.tenant_id, OLD.world_id, OLD.timeline_id, OLD.principal_id)
      AND a.command_id IN (OLD.act_id, regexp_replace(OLD.act_id, ':act$', ''));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_attempt_words() FROM PUBLIC;
CREATE TRIGGER forget_attempt_words AFTER DELETE ON clockgrove.player_history
  FOR EACH ROW EXECUTE FUNCTION clockgrove.forget_attempt_words();

INSERT INTO clockgrove.player_attempt_words
  (tenant_id, world_id, timeline_id, principal_id, command_id, words)
  SELECT tenant_id, world_id, timeline_id, inputs->>'principalId', command_id, inputs#>>'{referee,action}'
    FROM clockgrove.authority_decisions WHERE inputs#>>'{referee,action}' IS NOT NULL;
ALTER TABLE clockgrove.authority_decisions DISABLE TRIGGER authority_decisions_immutable_rows;
UPDATE clockgrove.authority_decisions SET inputs = inputs #- '{referee,action}'
  WHERE inputs#>>'{referee,action}' IS NOT NULL;
ALTER TABLE clockgrove.authority_decisions ENABLE TRIGGER authority_decisions_immutable_rows;
