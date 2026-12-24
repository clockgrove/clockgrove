# Make a text-first world

Write the world yourself. Use original names, places, puzzles and prose. From the person's
idea, describe the first thing they can try and what would count as winning. For every choice
offer a suggestion and a reason. For example, “I suggest the tide gauge speaks in clipped
sentences because a rising tide gives you little time to read. Does that fit?” Let them
change your suggestions. Ask about consequential tradeoffs before building around them.

## Look, media and consent

- Suggest a palette, perspective and tone with reasons using the **Reach version 0** look
  step. Wait for their explicit yes before writing look.json or setting the style bible.
  If declined, keep working on the text draft and checks locally without setting a look.
  Once agreed, use the normal brief, look preview, free scaffold and session steps for a
  new repository. Keep its web demo separate from the text world. Skip the web URL handoff.
  Use the approved bible for reference art and all pictures. A changed look needs a new yes.
- Suggest text alone because it works without keys or purchases. Ask which media to allow.
  Restrict even proposals for generation to the allowed media. When media work is requested,
  follow **Before the first paid step** in order, starting with prices and the real
  `node <skill>/scripts/budget-estimate.mjs <command> --args <json>` forecasts. Show the
  sum, rounded suggestion, any lower existing cap and why these steps justify the amount.
  Wait for their explicit yes before setting the media budget, even for a lower limit.
  Without a usable estimate or agreement leave the profile alone and continue free.
  Never publish or spend without separate approval for each. Keep the settings, key,
  exact capped forecast and spend reporting steps intact.

## Write draft.json

Use the following shape. Replace the example and extend the map to suit the idea.
Use the narrator's voice throughout descriptions, clues and warnings. Set the voice and
media in the draft's top-level `presentation`. The compiler includes them in the built
visitor policy and copies them to `presentation.json`. Include `text` and only the
agreed additions from `image` and `audio`.

```json
{
  "id": "tidal.post",
  "presentation": { "voice": "Report in short sentences like a harbour master.", "media": ["text"] },
  "placements": { "post.keeper": "post.quay", "post.bell": "post.pier" },
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "post.quay",
    "spaces": [
      { "id": "post.quay", "name": "Quay", "description": "The tide is due. A boardwalk leads east.",
        "exits": [{ "name": "east", "to": "post.pier", "lit": true }] },
      { "id": "post.pier", "name": "Pier", "description": "The planks shiver. Feel along the rail.",
        "dark": true, "exits": [{ "name": "west", "to": "post.quay", "lit": true }] }
    ],
    "entities": [
      { "id": "post.keeper", "name": "Venn", "description": "The keeper points to a missing bell on the duty chart." },
      { "id": "post.bell", "name": "Bell", "description": "A wet iron lip.", "discoverBy": "touch" }
    ],
    "stateConditions": [
      { "entityId": "post.bell", "state": "found", "actions": ["touch"], "dark": true,
        "reason": "Follow the vibration without the glare." }
    ],
    "game": {
      "points": [{ "id": "arrival", "when": { "kind": "moved", "spaceId": "post.pier" }, "value": 2 }],
      "maximumScore": 2, "win": { "points": ["arrival"] }
    }
  }
}
```

Place every object and inhabitant by ID. Write exits in both directions where return is
possible. Darkness blocks sight without a burning light. Leave `lit` off a passage that
must be learned or illuminated. Mark light sources with `light: true`. To carry one,
add policy `mobility` with `archetypes` such as `[{"id":"post.lamp-kind","mobility":"world"}]`
for entity `post.lamp`, `acceptsGifts: []` and `bindings` containing
`{"policyId":"carry","policyVersion":"1","scopeType":"world","scopeId":"tidal.post","rules":{"pickup":"allow","drop":"allow","crossSpace":"allow"}}`.
Match the world ID. Keep scenery anchored.

Make puzzle solutions count. For example, give a tool `toolUses: ["open"]`, its target
both `targetUses` and `visitorUses` of `["open"]`, and gate the target's `opened` state
on `dark: false` with a helpful refusal. Use `irreversible: true` for a one-way use that
needs confirmation. Award a point for `{"kind":"use","targetId":"post.lock","use":"open"}`
as its `when`. Include each required point ID in `win.points` and update the maximum.

## Hazard and recovery alternative

For a dangerous retrieval, propose an [expedition](https://github.com/clockgrove/clockgrove/blob/main/docs/world-and-play.md#game) because it actually models exposure
and recovery. Explain that it replaces custom points and conditions. Use plain spaces
and entities, omitting darkness flags, mobility, sounds, discovery, special uses and
state conditions. Set `entrySpaceId` to the safe place the visitor returns to after
death. Place a light there and a differently named prize in the hazard. Give the hazard
one safe approach with an exit back. Carried items fall at that approach on death.
Choose a safe fuel source and a capacity of 1 through 6 under the expedition rules.
The light must be burning to take the prize. Returning home with it wins. For example,
with those IDs declared, replace the entire `game` value with:

```json
{
  "expedition": {
    "lightId": "post.lamp", "treasureId": "post.seal", "source": "post.pump",
    "hazard": "post.vat", "capacity": 4, "goal": "Bring the copper seal to the quay.",
    "litWarning": "Flame turns green.", "darkWarning": "Your eyes sting.",
    "retreat": "Back to the gantry.", "urgent": "Leave now or suffocate."
  }
}
```

## Check each revision

Run this after every change, including repairs, even when only words or media change.
Use a fresh output name each time and the installed command array.

```sh
clockgrove pack from-text --brief draft.json --out text-pack
clockgrove pack check --pack text-pack
```

The first command builds and runs the same check as `clockgrove pack winnability --pack text-pack`.
On success, the second uses the toolchain’s Wrangler peer to check the pack and replay its generated opening scenario.
Never edit the generated pack directly. Inspect the walkthrough against the intended
solutions. On refusal keep the last good pack. Repair field errors, follow the reported
route into a trap and add a way back, or restore a missing prerequisite for an unreachable
goal. Preserve the challenge. If a failure repeats or a repair changes the premise, stop
and propose a fix with a reason for the person to choose. Never claim readiness on failure.

After success, commit the draft and checked pack together in the world repository.
Tell the person where the pack is, describe the opening in their chosen voice and
suggest a first action without spoiling the solution. The web demo runs a separate quest.
