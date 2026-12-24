---
name: product-experience
description: Clockgrove's product-experience lens for clockgrove/clockgrove. Use when designing or reviewing anything a player or operator reaches through the engine's protocol (observation, conversations, Why, Influence, return after time away, authoring), or any feature that could drift toward a generic chatbot, an agent dashboard or a simulation control panel.
---

# Product experience

Clockgrove should feel like **a world worth caring about**, not an AI demo wearing a game skin. It is the engine for any world: design for any world pack, and keep `worlds/fixture` working. User interfaces live in downstream clients; the engine shapes what they can show through its protocol.

## Where the authority lives

These win over this page.

- `BRAND.md`: brand pillars (§4), dynamic-world storytelling (§8), brand test (§11).
- `docs/protocols/scene-protocol.md` and `docs/protocols/realtime-projection.md`: what a client may show.
- `docs/protocols/conversations.md` and `docs/protocols/timelines.md`: Talk, Say, voice modes and preview timelines.
- `docs/policy/ai-content-disclosure.md`: how model-made content is disclosed to players.
- `docs/adr/clockgrove-adr-world-personas-and-object-mobility-policy.md`: human participation.

## Keep the operations distinct

Each has its own audience and authority:

| Operation | What it is |
| --- | --- |
| Observe | inspect authorized state; moving the camera moves no persona, actor or object |
| Talk | a durable, attributed conversation with an actor |
| Why | an explanation from recorded evidence; narration may sit on top, never replace it |
| Influence | a suggestion, teaching or offer that enters the actor's decision; not control |
| Public speech | a committed speech act resolved through audience rules |
| Physical action | a typed command (give, place, move, pick up, use) |
| Authoring | an explicit operator mode producing a validated, previewable changeset |

Prose never silently performs a physical or authoring change.

## The world continues beyond the frame

A good feature strengthens persistence, visible consequence, understandable motivation, relationship continuity, spatial coherence, memory, or curiosity on return. Ask what happens before the player arrives, while they watch, after they leave and when they return. "While you were away" is built from material events, not generated flavour text.

## Actors, objects and places

- Characters are actors inside a world, not mascots or chat endpoints. For an actor-facing feature ask what it needs, what it could perceive, what memory applies, what actions are available, what changes later, and whether Why can show it.
- "Talk to anything" does not make everything sentient. Disclose the mode: embodied dialogue, interpreted perspective, or operator inspection. An interpreted object never invents an actor's private beliefs.
- A modest interaction that becomes durable history beats a clever conversation that changes nothing.

## Avoid generic AI UX

No prompt-box-first flows, agent status boards, token counters, raw chain-of-thought, "autonomous agent" jargon, or a list of bots instead of a place. Technical detail belongs to inspector and developer surfaces.

## Review questions

- Does it make the world feel more alive, or just add a control?
- Is surprising behaviour explainable from recorded evidence?
- Does it respect actor agency and world authority, and keep objective and subjective truth apart?
- What persists, and what is presentation only?
- What does the player get when a model or provider fails? Is there a deterministic or text fallback?
- Does it work through the plain-text client?
- Does it stay world-agnostic?

## For a product design, state

The flow, the semantic operation beneath it, what is durable and what is presentation, the authority involved, the degraded experience, the text equivalent, and the evidence that it is better rather than merely bigger.

[word-budget]: # (660)
