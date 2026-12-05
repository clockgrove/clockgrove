---
name: adversarial-design-review
description: A structured attempt to break a Clockgrove design before it is built. Use before freezing a consequential design, adopting a new framework or provider, changing a durable contract or ADR, or when a proposal looks elegant but may hide authority, failure, scale, scope, privacy or product risks.
---

# Clockgrove Adversarial Design Review

Try to break the proposal while change is cheap. Attack assumptions, not style.

## Inputs

Read the proposal, the documents it claims to follow (ADRs, PRD and architecture sections, wave plan, and the package contract from the Documentation map in `AGENTS.md`), and `architecture-guardian`. Check every claim against those documents, not memory. Supporting reviews are rationale, not authority (`docs/clockgrove-documentation-index.md` §2).

Start with:

- What must be true for this to work, and what is unproven?
- What happens when each dependency is unavailable, duplicated, stale or slow?
- Which responsibility stays ours after adopting the framework or service?
- What complexity is moved rather than removed?

## Pressure tests

Run the ones that apply.

1. **Product.** Which user outcome improves? Does the current wave need it? If not, prefer a seam. Does it drift toward a generic agent framework, game backend or billing system?
2. **Authority.** Draw the fact-ownership map. Look for two writers of one fact, a cache or provider becoming authority, Management writing world truth, a UI, model or tool mutating directly. If nobody can say which side wins a disagreement, the design is incomplete.
3. **Failure.** Inject failure at each interruption point in `architecture-guardian`, plus lease or epoch change, partition and partial batches. Does any retry duplicate money, messages, objects, actors, genesis, memories or events?
4. **Durability.** What lives only in memory or on local disk? Can a blank process rebuild? Are durable IDs independent of runtime instances?
5. **Scale.** Logical versus active population, hot partitions, fan-out. Can a broad event avoid one write per dormant actor? Where is global coordination hidden? What measured threshold triggers partitioning?
6. **Framework or provider.** What does it delete? Does it add a second state machine or retry model? Are its durability semantics compatible? Can it sit behind a project-owned adapter? Is it backed by current primary documentation? What is the way out?
7. **Data model.** Keep the index §9 terms distinct: workspace versus world membership, principal versus persona versus presence, mobility versus use, attribution versus sponsorship, event versus projection, logical actor versus runtime process, world time versus wall time, desired versus applied lifecycle.
8. **Security and privacy.** Who can forge each identity or permission field? Are trusted fields resolved server-side? Can projection leak private cognition (only `public_scene` enters shared projection)? Can guessed IDs cross a world or tenant? Does an admin or provider role grant in-world power? Is a denial safe for the caller?
9. **Replay and timelines.** Which nondeterministic inputs are recorded? Does replay resend external effects? Can a preview branch leak into live state? Are corrections append-only?
10. **Simplicity.** Propose at least one smaller alternative: a logical boundary before a service, an adapter with a fake before a provider, a project-owned state machine before a framework. If nothing important is lost, prefer it.

## Kill criteria

Recommend rejecting or deferring when the design creates conflicting authority, has unspecifiable recovery, expands scope without proving the wave outcome, leaks provider semantics into durable identity, duplicates a retry or durability model, needs global coordination for a local fact, cannot be qualified with realistic evidence, or solves a speculative problem better left as a seam.

## Output

1. Proposal in one sentence
2. What it gets right
3. Hidden assumptions
4. Authority risks
5. Failure and recovery risks
6. Scale and cost risks
7. Product and scope risks
8. Provider and lock-in risks
9. Smaller alternative
10. Recommendation: accept, accept with changes, defer, or reject
11. Changes required before implementation
12. Evidence that would prove the review wrong

Do not recommend building competing architectures side by side unless an experiment is wanted and has a bounded decision criterion.
