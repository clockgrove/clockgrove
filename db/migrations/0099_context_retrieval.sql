-- Issue 486: a turn's context manifest also cites the actor's own memories its search retrieved, at
-- most 20 (decided: about 200 tokens a short item against the 4,096-token budget), or one
-- `retrieval_unavailable` entry when the search failed. At most 256 documents, 16 history messages,
-- the input, 20 retrieved items and that one marker: 294. Manifests recorded before stay valid.
ALTER TABLE clockgrove.context_manifests DROP CONSTRAINT context_manifests_entries_check;
ALTER TABLE clockgrove.context_manifests ADD CONSTRAINT context_manifests_entries_check
  CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) BETWEEN 1 AND 294);

-- A retrieved entry cites a belief or episode by ID, the hash and size of its text and its rank.
-- That text is rendered from a small grammar, so its unsalted hash would let a reader confirm the
-- actor's private cognition by enumeration. A manifest that cites one is therefore read only by
-- whoever may read the rows it cites (0098's `cognitive_search_reader`): a holder of
-- `private_cognition`, or a participant of the turn's own session, whose search read them. An
-- inspector with `operator_evidence` alone still reads every other manifest, as before.
DROP POLICY manifest_reader ON clockgrove.context_manifests;
CREATE POLICY manifest_reader ON clockgrove.context_manifests FOR SELECT
  USING ((clockgrove.runtime_can_access(tenant_id, 'operator_evidence')
          OR (clockgrove.runtime_can_access(tenant_id, privacy_class)
              AND clockgrove.runtime_conversation_participant(tenant_id, session_id)))
         AND (NOT (entries @> '[{"source":"belief"}]' OR entries @> '[{"source":"episode"}]')
              OR clockgrove.runtime_can_access(tenant_id, 'private_cognition')
              OR clockgrove.runtime_conversation_participant(tenant_id, session_id)));
