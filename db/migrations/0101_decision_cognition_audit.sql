-- Issue 499: an inspector follows one routine decision back through the belief revisions it read,
-- their episodes and perceptions (`POST /v1/runtime/decision-cognition`). Each access is audited
-- as its own subject, the entry the JSON `[commandId, draftIndex]` of the decision. An access whose
-- ceiling lacks `private_cognition` is answered `withheld`, with nothing read, and recorded `allow`
-- with the new reason `withheld`, so it is told apart from a served chain. Additive: every earlier
-- subject, reason and row stays valid.
-- 0022 declared the reason check inline over two columns, so PostgreSQL named it for the table.
ALTER TABLE clockgrove.inspector_accesses
  DROP CONSTRAINT inspector_accesses_check,
  DROP CONSTRAINT inspector_accesses_subject_check,
  DROP CONSTRAINT inspector_accesses_subject_entry,
  ADD CONSTRAINT inspector_accesses_reason_code_check CHECK (
    (decision = 'allow' AND reason_code IN ('served', 'not-found', 'failed', 'withheld'))
    OR (decision = 'deny' AND reason_code IN (
      'world-participation-absent', 'runtime-grant-missing', 'authority-mismatch'
    ))
  ),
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
