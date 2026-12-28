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
  Restrict even proposals for generation to the allowed media. If they commission media,
  follow [the paid steps](paid.md), including the explicit text-world budget decision.

## Write draft.json

Use the following shape. Replace the example and extend the map to suit the idea.
Use the narrator's voice throughout descriptions, clues and warnings. Set the voice and
media in the draft's top-level `presentation`. The compiler includes them in the built
visitor policy and copies them to `presentation.json`. Include `text` and only the
agreed additions from `image` and `audio`.

```json
{
  "id": "tidal.post",
  "presentation": {
    "voice": "Report in short sentences like a harbour master.",
    "media": [
      "text"
    ]
  },
  "placements": {
    "post.keeper": "post.quay"
  },
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "post.quay",
    "spaces": [
      {
        "id": "post.quay",
        "name": "Quay",
        "description": "The tide is due. A boardwalk leads east.",
        "exits": [
          {
            "name": "east",
            "to": "post.pier",
            "lit": true
          }
        ]
      },
      {
        "id": "post.pier",
        "name": "Pier",
        "description": "The planks shiver as the tide comes in.",
        "exits": [
          {
            "name": "west",
            "to": "post.quay",
            "lit": true
          }
        ]
      }
    ],
    "entities": [
      {
        "id": "post.keeper",
        "name": "Venn",
        "description": "The keeper points east to the pier."
      }
    ],
    "games": [
      {
        "id": "crossing",
        "name": "Arrival",
        "about": "Reach the final stop.",
        "space": "post.quay",
        "players": {
          "min": 1,
          "max": 1
        },
        "start": {
          "on": "world"
        },
        "score": {
          "name": "Passage",
          "points": [
            {
              "id": "arrival",
              "worth": 2,
              "when": {
                "is": "player-in",
                "space": "post.pier"
              }
            }
          ]
        },
        "endings": [
          {
            "id": "landed",
            "name": "Landed",
            "how": "Earn two points by reaching the final stop.",
            "says": "You made it.",
            "result": "win",
            "when": {
              "is": "score",
              "atLeast": 2
            },
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

Use one solo [game](https://github.com/clockgrove/clockgrove/blob/main/docs/world-and-play.md#game) starting with the world. The compiler enables guest play, sets
`livingOnly` and limits the world to one player. Time advances with play.
Place each entity by ID. Set the game's space to the entry place. Give each point
a unique ID, its worth and a condition. It scores once per player. Give each ending
a condition and result, including a reachable win. Explain the goal in `how`.
Use movement, pickup and drop for the winning route because the checker explores
those acts. Keep hidden information out of public descriptions.

## Check each revision


Run this after every change, including repairs, even when only words or media change.
Use a fresh output name each time and the installed command array.

```sh
clockgrove pack from-text --brief draft.json --out text-pack
clockgrove pack check --pack text-pack
```

The first command builds and runs the same check as `clockgrove pack winnability --pack text-pack --game crossing` (substitute the draft’s game ID).
On success, the second uses the toolchain’s Wrangler peer to check the pack and replay its generated opening scenario.
Never edit the generated pack directly. Inspect the walkthrough against the intended
solutions. On refusal keep the last good pack. Repair field errors, follow the reported
route into a trap and add a way back, or restore a missing prerequisite for an unreachable
goal. Preserve the challenge. If a failure repeats or a repair changes the premise, stop
and propose a fix with a reason for the person to choose. Never claim readiness on failure.

After success, commit the draft and checked pack together in the world repository.
Tell the person where the pack is, describe the opening in their chosen voice and
suggest a first action without spoiling the solution. For local play run `clockgrove world dev --pack text-pack`. On its `/mcp`,
call `play_start` with `entry: "one"`. Keep the token private. Pass it to
`play_act`. Send the player's choice from `may.act` unchanged as `action`, or
complete a form from optional `may.inputs` with their answers. Ask before confirming.
Use the list to choose and check an act. Reveal a use the player hasn't thought
of only if they ask for help. Pass the token to `play_games` to check the score
and ending. Narrate only what this player perceived.
The web demo runs a separate quest.
