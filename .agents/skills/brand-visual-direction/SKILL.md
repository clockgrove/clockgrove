---
name: brand-visual-direction
description: How to create or review Clockgrove's own brand art and copy in clockgrove/clockgrove. Use for website, documentation and marketing illustrations, demo key art, icons and diagrams, image-generation prompts for them, and brand copy. Not for a world pack's art, which follows that world's style bible in its own repository.
---

# Clockgrove Brand and Visual Direction

Clockgrove looks like a living illustrated world: warm, busy, inspectable, persistent and causal. Intelligence shows through behaviour and consequence, never AI imagery.

## Pick the right authority

| Work | Authority |
| --- | --- |
| Brand idea, voice, naming, population rule | `BRAND.md` |
| Brand art and image generation for it | `STYLE.md` |
| Logo files and their use | `assets/brand/clockgrove/README.md` |
| A world's art, cast, setting and prompts | that world's style bible in its own repository |
| Disclosing AI-made content to players | `docs/policy/ai-content-disclosure.md` |

Read the authority first; it wins over this page. The engine is world-agnostic, so world-specific setting, characters and palettes stay with the world.

## Rules that never bend

- No humans and no robots (`BRAND.md` §5, `STYLE.md` §2). People appear only indirectly: selection, notes, nameplates, viewpoint.
- No generic AI aesthetics: neon gradients, circuit boards, glowing brains, holograms, chrome sci-fi.
- Original work only. Take the spirit of a busy animal-town picture book (`BRAND.md` §7); never reproduce a specific copyrighted work.
- Every scene shows state and history: causes, objects in transit, unfinished actions.

## Making an image

1. Build the prompt with `STYLE.md` §14, starting from the nucleus (§15) and the scene pattern (§16).
2. Describe activity, state and causality in general terms; a world's cast comes from its own guide (`STYLE.md` §17).
3. Review against the rejection criteria (§18), the final visual test (§19) and the brand test (`BRAND.md` §11).
4. Before committing generated media, record how it was made (disclosure policy). Media generated from a third-party source also needs a `provenance.json` entry and a `REUSE.toml` annotation (`clean-room-provenance`).

## Writing copy

Follow `BRAND.md` §9 (voice) and §10 (naming).

## Output

For creative work, give a brief: world state, focal action, micro-stories, causal evidence, composition, rendering, constraints. For a review, name the `BRAND.md` and `STYLE.md` rules the work meets or breaks.

[word-budget]: # (420)
