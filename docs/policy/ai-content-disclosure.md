# AI content disclosure policy

Clockgrove follows Steam’s two disclosure categories for player-facing AI content ([PC Gamer report](https://www.pcgamer.com/software/ai/steam-updates-ai-disclosure-form-to-specify-that-its-focused-on-ai-generated-content-that-is-consumed-by-players-not-efficiency-tools-used-behind-the-scenes/)). The linked plans retain their acceptance criteria.

[word-budget]: # (25)

## Pre-generated content

Assets made with AI before shipping: sprites, art, audio, text.

- **Who discloses.** Clients own and disclose their AI-made assets. The engine holds only asset IDs, no files, provenance or reviews.
- **Per asset.** An asset records how it was made as an [IPTC Digital Source Type](https://cv.iptc.org/newscodes/digitalsourcetype/) (`trainedAlgorithmicMedia`, `compositeWithTrainedAlgorithmicMedia` or `digitalCreation`), in its provenance record and embedded in the file's XMP, so any tool or store can read it. Assetgrove writes it.
- **Review.** Every asset, AI-made or otherwise, requires a named human reviewer’s approval before shipping. Assetgrove never approves assets.

[word-budget]: # (94)

## Live-generated content

Model output players see at runtime: actor conversations, actor speech, interpreted perspectives, generated text and summaries.

- **Disclosed where it appears.** The client labels it in place, using the voice mode and disclosure text the engine sends ([conversations](../protocols/conversations.md#sessions-messages-and-turns), [scene protocol](../protocols/scene-protocol.md)). Each session, and each ambiguous answer, is labelled cognitive (the actor's own words), interpreted (a narrated reading of modeled state; the object is not sentient) or canonical/operator (an authorized explanation from world evidence).
- **Visitor actions.** Why, and a private [game](../world-and-play.md#game)'s [answer](../protocols/private-games/referee.md) and journal, label each recorded referee outcome “AI decision” in interpreted voice, including when nothing changed. It cites the public event and gives the engine’s reason and any resulting mark. Visitor text, identity and model receipts stay private.
- **In conversations.** A session shows the world's AI disclosure when it starts and every 3 hours after, with a warning that companion chatbots may not suit some minors. The wording is world data (`clockgrove.ai-disclosure-policy`); the engine holds none ([AI disclosure](../protocols/conversations.md#ai-disclosure)).
- **Adults only.** With `adults-only-free-text-chat`, Say, Talk and new sessions need a token's verified age claim, checked before any model call; watching stays open. Age assurance is the world operator's duty ([runtime runbook](../runbooks/runtime.md#trusted-token-issuers)).
- **Authoring and previews.** Authoring shows its mode and authority, and preview results separate model-generated hypotheses from simulated consequences ([Wave 7 §12](../waves/clockgrove-wave-7-rules-timelines-authoring-implementation-plan.md#12-fast-forward-and-comparison), [§14](../waves/clockgrove-wave-7-rules-timelines-authoring-implementation-plan.md#14-authoring-web-experience)).
- **The demo.** The Wave 8 demo covers every response mode, each answer carries its mode and evidence, and players are tested on telling them apart ([Wave 8 §9.1](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#91-required-modes-in-the-yard), [§9.2](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#92-grounding), [RW-0806](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#rw-0806--objectspace-conversation-and-interaction-polish), [§16.2](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#162-product-rubrics)).

[word-budget]: # (252)

### Guardrails

- **Grants.** Models propose; they never mutate the world directly. An actor's proposal runs only under capability grants no wider than the member it talks with ([capabilities](../protocols/capabilities.md#grants-budgets-and-revocation)). An effectful MCP call needs an approval from the designated principal ([MCP](../protocols/mcp/approvals.md#approval-ledger)).
- **Privacy.** Tenant, timeline and session privacy is enforced in SQL and application paths. Credentials are their own privacy category and never reach a model ([shared contracts](../protocols/shared-contracts.md), [database runbook](../runbooks/database.md)).
- **Moderation.** A moderation judge can attach a disposition to an inbound message ([decision shadow](../protocols/decision-shadow.md#moderation-and-prompt-injection)). A stated minor opens a [case](../protocols/decision-shadow.md#cases) a person decides; no model sanctions anyone. Operator mute and capability revocation act without waiting for the model ([channels](../protocols/channels.md), [capabilities](../protocols/capabilities.md#grants-budgets-and-revocation)).

[word-budget]: # (111)

### Reporting

Players can mute, block and report an actor's proactive contact, and report public or shared content, through the GA moderation hooks ([Wave 9 §7.1](../waves/clockgrove-wave-9-ga-open-source-release-implementation-plan.md#71-controls)). Until those ship, open a GitHub issue, or follow [SECURITY.md](../../SECURITY.md) when the content exposes private data.

[word-budget]: # (42)

## Not player content

Development tools are not player content: Pendulum, coding agents, and models that help write code, docs or tests. Assets those tools make for players are pre-generated content.

[word-budget]: # (36)
