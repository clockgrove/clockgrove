# Make a text-first world

Write the world yourself. Use original names, places, puzzles and prose. From the person's
idea, describe the first thing they can try. If they want a game, agree on a win. For every choice
offer a suggestion and a reason. For example, “I suggest the tide gauge speaks in clipped
sentences because a rising tide gives you little time to read. Does that fit?” Let them
change your suggestions. Ask about consequential tradeoffs before building around them.

## Look, media and consent

- Use the look in their brief. Suggest missing details with reasons using the
  **Reach version 0** look step. Wait for their explicit yes before writing look.json or setting the style bible.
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

Choose the clock separately from the games. Set top-level `"time": "own"` to let
time pass between visits, or `"time": "play"` (the draft default) to advance only
with acts. With `"time": "either"` the person starting the world chooses, with
time running on its own if they leave the choice open.

### Night Market · a world without a game

Save [Night Market](night-market.json) as `draft.json`. Its clock runs on its own.
Two visitors can each pick up a different thing under the red neon and offer a trade.
Neither has to win. Omit the games list from the policy or leave it empty.
[Check the draft](#check-each-revision) before playing.

### Tidal Post · a game with time moving with play

Save this draft instead for a crossing that waits while you read. Picture a pale
blue watercolour wash, white gulls and clean lines of sun on the pier.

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
        "proper": true,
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

Place each entity by ID. The compiler defaults to guest play with one player.
For one or more [games](https://github.com/clockgrove/clockgrove/blob/main/docs/world-and-play.md#game),
give each its own ID in `games`. Here the solo game starts with the world at the
entry place. Give each point
a unique ID, its worth and a condition. It scores once per player. Give each ending
a condition and result, including a reachable win. Explain the goal in `how`.
Keep clues in things the player can perceive. A narrator may know the solution, but
a player or resident learns only from their own experience.

## Five games to adapt

Each block is a whole alternative draft. Save just one as `draft.json`. Replace its
names, prose and puzzle together. Keep IDs consistent across the map, placements,
rules and goals. The compiler names each archetype by appending `-kind` to the
entity ID. To carry a thing between rooms, give that archetype world mobility
and permit pickup and crossing in the binding scoped to the draft ID.

For these games use the following check after every edit with a fresh output path.

```sh
clockgrove pack from-text --brief draft.json --out game-pack --search win
clockgrove pack check --pack game-pack
```

Read `result.walkthrough` and `result.ending`. Reject shortcuts that bypass the puzzle.
This search plays to one win. It cannot promise every branch is safe. For a full
search omit `--search win` as below. Repeated acts and ticking hazards can leave
that search incomplete. Report that separately.

### Find and act

A clue invites touch without naming the hidden letter. Award one point for
`sensed` and two for the actual pickup. Require all three. Use the player's
returned handle for a discovery when playing.

```json
{
  "id": "play.archive",
  "presentation": {"voice": "Speak like a meticulous printer.", "media": ["text"]},
  "placements": {"play.sort": "play.shop"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "play.shop",
    "spaces": [
      {
        "id": "play.shop",
        "name": "Print shop",
        "description": "Feel along the cracks in the type case.",
        "exits": []
      }
    ],
    "entities": [
      {
        "id": "play.sort",
        "name": "Brass Q",
        "article": "the",
        "description": "A curled tail catches your thumb.",
        "discoverBy": "touch"
      }
    ],
    "mobility": {
      "archetypes": [{"id": "play.sort-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "play.archive",
          "rules": {"pickup": "allow", "drop": "allow", "moveWithinSpace": "allow", "crossSpace": "allow"}
        }
      ]
    },
    "games": [
      {
        "id": "play.archive",
        "name": "Lost type",
        "about": "Find the missing type by feel and pick it up.",
        "space": "play.shop",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [
            {"id": "found", "worth": 1, "when": {"is": "sensed", "thing": "play.sort"}},
            {
              "id": "lifted",
              "worth": 2,
              "when": {"is": "acted", "act": "pickup", "thing": "play.sort"}
            }
          ]
        },
        "endings": [
          {
            "id": "done",
            "name": "Lost type",
            "how": "Find the missing type by feel and pick it up.",
            "says": "The alphabet is whole again.",
            "result": "win",
            "when": {"is": "score", "atLeast": 3},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

### Leave a change behind

Match the crank’s tool use to the sluice’s target and visitor permissions.
Require the crank in hand. Test that the sluice is still open on the later
drop, so touching the tool alone earns nothing.

```json
{
  "id": "play.thaw",
  "presentation": {"voice": "Use the sounds of running water.", "media": ["text"]},
  "placements": {"play.crank": "play.mill", "play.sluice": "play.mill"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "play.mill",
    "spaces": [
      {
        "id": "play.mill",
        "name": "Dry mill",
        "description": "A square socket pierces the sluice.",
        "exits": []
      }
    ],
    "entities": [
      {
        "id": "play.crank",
        "name": "Oak crank",
        "article": "the",
        "description": "A square end fits snugly in your palm.",
        "toolUses": ["open"]
      },
      {
        "id": "play.sluice",
        "name": "Sluice",
        "article": "the",
        "description": "A gate across the millrace.",
        "targetUses": ["open"],
        "visitorUses": ["open"],
        "heldToolUses": ["open"]
      }
    ],
    "mobility": {
      "archetypes": [{"id": "play.crank-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "play.thaw",
          "rules": {"pickup": "allow", "drop": "allow", "moveWithinSpace": "allow", "crossSpace": "allow"}
        }
      ]
    },
    "games": [
      {
        "id": "play.thaw",
        "name": "First water",
        "about": "Use the crank to open the sluice, then leave the crank behind.",
        "space": "play.mill",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [
            {
              "id": "flow",
              "worth": 1,
              "when": {
                "is": "all",
                "of": [
                  {"is": "thing-state", "thing": "play.sluice", "state": "opened"},
                  {"is": "dropped", "thing": "play.crank"}
                ]
              }
            }
          ]
        },
        "endings": [
          {
            "id": "done",
            "name": "First water",
            "how": "Use the crank to open the sluice, then leave the crank behind.",
            "says": "Water sings in the furrows.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

### Carry light through darkness

The lantern must travel with the player. Leave the upward passage unlit.
Try going up without lighting the wick, then light it and go up. Check for
both possession and a burning lamp at the destination.

```json
{
  "id": "play.stars",
  "presentation": {"voice": "Speak in hushed fragments.", "media": ["text"]},
  "placements": {"play.lamp": "play.tent"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "play.tent",
    "spaces": [
      {
        "id": "play.tent",
        "name": "Camp",
        "description": "A track leads in.",
        "exits": [{"name": "inside", "to": "play.tunnel"}]
      },
      {
        "id": "play.tunnel",
        "name": "Tunnel",
        "description": "Silver arrows point up.",
        "exits": [{"name": "back", "to": "play.tent"}, {"name": "up", "to": "play.dome"}],
        "dark": true
      },
      {
        "id": "play.dome",
        "name": "Observatory",
        "description": "A slot frames the sky.",
        "exits": [{"name": "down", "to": "play.tunnel"}]
      }
    ],
    "entities": [
      {
        "id": "play.lamp",
        "name": "Lantern",
        "article": "the",
        "description": "A wick waits for a spark.",
        "light": { "flame": true, "heat": true }
      }
    ],
    "mobility": {
      "archetypes": [{"id": "play.lamp-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "play.stars",
          "rules": {"pickup": "allow", "drop": "allow", "moveWithinSpace": "allow", "crossSpace": "allow"}
        }
      ]
    },
    "games": [
      {
        "id": "play.stars",
        "name": "Star walk",
        "about": "Carry a burning lantern through the tunnel to the dome.",
        "space": "play.tent",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [
            {
              "id": "sky",
              "worth": 1,
              "when": {
                "is": "all",
                "of": [
                  {"is": "player-in", "space": "play.dome"},
                  {"is": "player-holds", "thing": "play.lamp"},
                  {"is": "thing-state", "thing": "play.lamp", "state": "burning"}
                ]
              }
            }
          ]
        },
        "endings": [
          {
            "id": "done",
            "name": "Star walk",
            "how": "Carry a burning lantern through the tunnel to the dome.",
            "says": "The dome fills with stars.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

### Give a resident what they want

A manner makes Reed a character. Allow giving, list Reed as a recipient
and narrow the acceptable gifts with `wants`. Score a successful handoff.
Dropping the string at Reed’s feet cannot win.

```json
{
  "id": "play.encore",
  "presentation": {"voice": "Call the steps of a dance.", "media": ["text"]},
  "placements": {"play.reed": "play.stage", "play.wire": "play.stage"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "play.stage",
    "spaces": [{"id": "play.stage", "name": "Bandstand", "description": "A tune breaks off.", "exits": []}],
    "entities": [
      {
        "id": "play.reed",
        "name": "Reed",
        "proper": true,
        "description": "The fiddler holds up a snapped string.",
        "manner": {"wants": ["play.wire"]}
      },
      {"id": "play.wire", "name": "Silver string", "article": "the", "description": "Coiled and ready to fit."}
    ],
    "mobility": {
      "archetypes": [{"id": "play.wire-kind", "mobility": "world"}],
      "acceptsGifts": ["play.reed"],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "play.encore",
          "rules": {
            "pickup": "allow",
            "drop": "allow",
            "moveWithinSpace": "allow",
            "crossSpace": "allow",
            "give": "allow"
          }
        }
      ]
    },
    "games": [
      {
        "id": "play.encore",
        "name": "Last dance",
        "about": "Give the fiddler a new string.",
        "space": "play.stage",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [{"id": "gift", "worth": 1, "when": {"is": "acted", "act": "give", "thing": "play.wire"}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "Last dance",
            "how": "Give the fiddler a new string.",
            "says": "The dancers whirl again.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

### Fetch and return

Warn at the dock and again on entry. The short trip fits the exposure window.
Lingering risks a fatal decision. Ask before confirming it. The setback wakes
the player outside the smoke and leaves the cargo behind for another attempt.
Require the log in hand back at the dock.

```json
{
  "id": "play.rescue",
  "presentation": {"voice": "Give crisp rescue instructions.", "media": ["text"]},
  "placements": {"play.log": "play.launch"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "play.dock",
    "spaces": [
      {
        "id": "play.dock",
        "name": "Dock",
        "description": "The launch is smoking. Board only if ready.",
        "exits": [{"name": "board", "to": "play.launch"}]
      },
      {
        "id": "play.launch",
        "name": "Launch",
        "description": "Smoke rolls across the deck.",
        "exits": [{"name": "leave", "to": "play.dock"}]
      }
    ],
    "entities": [{"id": "play.log", "name": "Ship log", "article": "the", "description": "The roll of the crew."}],
    "mobility": {
      "archetypes": [{"id": "play.log-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "play.rescue",
          "rules": {"pickup": "allow", "drop": "allow", "moveWithinSpace": "allow", "crossSpace": "allow"}
        }
      ]
    },
    "harm": true,
    "actLengths": {"move": 1000, "pickup": 1000},
    "playerNeeds": {
      "dangers": [
        {
          "spaceId": "play.launch",
          "warnings": [{"afterMs": 0, "text": "Smoke! Grab the log and get out."}],
          "fatalAfterMs": 3500
        }
      ],
      "setback": {"wakeSpaceId": "play.dock", "drop": "all", "healthCost": 100, "extinguish": true}
    },
    "games": [
      {
        "id": "play.rescue",
        "name": "Ash run",
        "about": "Bring the log back to the dock before the smoke overwhelms you.",
        "space": "play.dock",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [
            {
              "id": "safe",
              "worth": 1,
              "when": {
                "is": "all",
                "of": [
                  {"is": "player-in", "space": "play.dock"},
                  {"is": "player-holds", "thing": "play.log"}
                ]
              }
            }
          ]
        },
        "endings": [
          {
            "id": "done",
            "name": "Ash run",
            "how": "Bring the log back to the dock before the smoke overwhelms you.",
            "says": "All hands accounted for.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

## Check each revision

For the introductory crossing, use the full search.
Run this after every change, including repairs, even when only words or media change.
Use a fresh output name each time and the installed command array.

```sh
clockgrove pack from-text --brief draft.json --out text-pack
clockgrove pack check --pack text-pack
```

The first command builds the pack and checks visitor play. Without games, check
the opening and try the suggested actions. There is no win to replay. For each
game the compiler checks winnability, reporting several games in draft order.
For the crossing alone the check is `clockgrove pack winnability --pack text-pack --game crossing`.
On success, the second uses the toolchain’s Wrangler peer to check the pack and replay its generated opening scenario.
Never edit the generated pack directly. Compare each winning walkthrough with its intended solution. On refusal keep the last good pack. Repair field errors, follow the reported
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
of only if they ask for help. For games, pass the token to `play_games` to check the score
and ending. Narrate only what this player perceived.
The web demo runs a separate quest.

## Replay a win with one player or two

Save the winning `result.walkthrough` array in the pack's tests. Replay it after
an edit with `clockgrove pack walkthrough`, passing the pack directory, game ID
and saved steps as below. Check that the ending still matches the intended win.
Keep the solution out of the player's opening description.

For a shared light puzzle, start from the complete [Humming cave pack](https://github.com/clockgrove/clockgrove/tree/main/examples/world-packs/humming-cave).
From the Clockgrove repository root, compare its two solutions.

```sh
clockgrove pack walkthrough --pack examples/world-packs/humming-cave --game humming --steps "$(cat examples/world-packs/humming-cave/walkthrough.json)"
clockgrove pack walkthrough --pack examples/world-packs/humming-cave --game humming --steps "$(cat examples/world-packs/humming-cave/walkthrough-two.json)"
```

Both walks end at `home`. In the second, player two carries the lantern and
puts it out at the seep. Player one feels for the stone and uses the handle
they learned by touch to take it home. Carrying the light gives player two
no knowledge of that handle. See the [living examples](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#play-the-living-examples)
for Bellwater and Expedition, including their two-player solutions.

Next, run [The last cue and Bellwater](curtain.md) to write hints, admit players
by role, time a round, fasten a door, save a win and prepare a private release.
For shops, wages, trades, lessons, hidden hands, resident decisions, structures, seeds, scripted
play, playtests and spending, read [shops, lessons, secrets and checks](craft.md).
