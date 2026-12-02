-- Issue 486: a turn's context manifest also cites the actor's own memories its search retrieved, at
-- most 20 (decided: about 200 tokens a short item against the 4,096-token budget), or one
-- `retrieval_unavailable` entry when the search failed. At most 256 documents, 16 history messages,
-- the input, 20 retrieved items and that one marker: 294. Manifests recorded before stay valid.
ALTER TABLE clockgrove.context_manifests DROP CONSTRAINT context_manifests_entries_check;
ALTER TABLE clockgrove.context_manifests ADD CONSTRAINT context_manifests_entries_check
  CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) BETWEEN 1 AND 294);
