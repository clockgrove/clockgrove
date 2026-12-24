---
name: actor-cognition-memory
description: Rules for designing or implementing Clockgrove actor cognition in clockgrove/clockgrove. Use for perception, conversations, the model gateway, decision points, context assembly, tools and MCP, memory, beliefs, relationships, field guides, social learning, actor-authored SKILL.md and compiled policy, or any model-backed actor behaviour.
---

# Clockgrove Actor Cognition and Memory

Actors act on what they perceived, remember, believe and learned. Cognition stays subjective, inspectable, bounded, and unable to change physical truth.

## Authority

These documents win over this page.

- Boundaries: Wave 6 §3 in `docs/waves/`.
- Decision tiers: `docs/adr/clockgrove-adr-actor-decision-ladder.md`.
- Field guides and counterfactual Why: `docs/adr/clockgrove-adr-field-guides-and-counterfactual-why.md`.
- Contracts: `docs/protocols/` (`conversations.md`, `conversation-fibers.md`, `runs.md`, `context-assembly.md`, `capabilities.md`, `mcp.md`, `decision-shadow.md`), `packages/model-gateway/docs/model-gateway.md`, `packages/kernel/docs/perception.md` and `utility-decisions.md`.

## The boundary

Cognition may receive authorized perceptions, retrieve its own context, converse, call granted tools and **propose** speech, world commands, memory changes and plans. It may not write physical state, fabricate perception, treat model text as fact, widen its grants, skip expected revisions or write another actor's private cognition. Every behaviour-affecting result becomes a typed, validated Journal event, so the world stays replayable.

## Rules

- **Keep epistemic kinds apart.** Perception, episode, claim, evidence, belief, relationship, summary and skill are separate state classes (Wave 6 §3.1). Testimony is not firsthand experience. Summaries keep source links and uncertainty. Embeddings and indexes are rebuildable projections.
- **Decide at the lowest tier that can.** Tiers: reflex, utility scoring, compiled policy, bounded decision model, open-ended LLM. A tier that cannot decide abstains with a recorded reason. Tiers 1–3 run the world with models off. A decision model picks only among kernel-validated candidates, through a configured alias, with a budget and a deterministic fallback. Replay reads recorded answers and calls no model.
- **Wake on relevance.** Perception is actor-relative and policy-filtered (location, senses, audience, privacy, timing). Resolve audiences; do not fan every event out to every actor. A logical actor stays dormant until something needs it.
- **Authorize before retrieving.** Each turn records a context manifest: every candidate source with its version, trust label and decision, and the rule behind each exclusion (`context-assembly.md`). Raw prompts, transcripts and provider payloads are protected evidence, not context.
- **Clockgrove owns the run loop**, even when an SDK runs the model: aliases, proposal schemas, approvals, run and step evidence, retries, fallback and telemetry. Provider SDK objects never become durable identity.
- **A tool call is a proposal** to the capability layer. External effects use intent, outbox, idempotency and a recorded disposition; replay never resends them; preview timelines block or simulate them.
- **A session is a transcript and execution scope**, not memory or identity. Keep apart: streamed provisional text, the final message, private Caretaker Talk, public speech, proposed actions, committed effects and memory changes.
- **Memory writes are change sets** against governed, versioned actor documents, with evidence, source type, preconditions, size bounds, privacy scope and a contradiction policy. A model never rewrites a whole memory store.
- **Learning stays the learner's.** Actor-authored `SKILL.md` and compiled policy are actor-scoped, evidence-linked, versioned and governed on adoption and invalidation. A taught lesson is stored as the learner's testimony or observed demonstration. Field guides are attributed testimony, never world truth.
- **Why without hidden reasoning.** Store no chain-of-thought. Explain from perceptions, retrieved evidence, candidates and scores, the selected proposal, receipts, the authority result and event links.
- **Degrade, never stop.** Define behaviour for an unavailable provider, an exhausted budget, failed retrieval, a denied tool, an interrupted run and stale compiled policy.

## Proving it

Test behaviour: a later choice changes after an episode; contradiction revises a belief; a taught skill changes behaviour; privacy blocks cross-actor leakage; models-off keeps routine behaviour; a stale proposal is refused at commit. Placement and budget follow `docs/runbooks/testing.md`.

## Output

Specify perception inputs, the context manifest, the decision tier and activation policy, model and tool contracts, the proposal or change-set schema, persistence and provenance, commit-time revalidation, privacy, fallback, and the behavioural test.

[word-budget]: # (720)
