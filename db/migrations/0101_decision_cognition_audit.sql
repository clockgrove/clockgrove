-- Issue 499: an inspector follows one routine decision back through the belief revisions it read,
-- their episodes and perceptions (`POST /v1/runtime/decision-cognition`). Each access is audited
-- as its own subject, the entry the JSON `[commandId, draftIndex]` of the decision. Additive: every
-- earlier subject and row stays valid.
ALTER TABLE clockgrove.inspector_accesses
  DROP CONSTRAINT inspector_accesses_subject_check,
  DROP CONSTRAINT inspector_accesses_subject_entry,
  ADD CONSTRAINT inspector_accesses_subject_check CHECK (
    subject IN (
      'causal-chain', 'runtime-state', 'event', 'scheduled-action', 'client-view', 'agent-runs',
      'context-manifest', 'actor-documents', 'usage-events', 'actor-mute', 'journal',
      'usage-webhook', 'usage-budget', 'usage-admission-hook', 'world-mode', 'world-offer',
      'world-graph', 'decision-cognition'
    )
  ),
  ADD CONSTRAINT inspector_accesses_subject_entry
    CHECK ((subject IN ('event', 'scheduled-action', 'usage-webhook', 'usage-budget',
      'usage-admission-hook', 'world-mode', 'world-offer', 'world-graph', 'decision-cognition')) = (entry_id IS NOT NULL));
