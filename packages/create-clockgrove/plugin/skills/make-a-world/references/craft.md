# Shops, lessons, secrets and checks

Read this after [text authoring](text.md) when the game needs money, trades, something to learn, a hidden hand,
a resident who decides or parts that hold each other up. Each draft below is complete. Build and win it with
`clockgrove pack from-text --brief draft.json --out text-pack --search win`, then change one thing at a time.

## Pay wages and sell from a shop

`economy` gives a draft its money. `kinds` names what can be counted and the archetype (`<entity>-kind@1`)
of a new pile. `amounts` puts a starting quantity in an entity, and `shops` sets prices. A `playerOffers` entry has the
`purpose` `wages`, `purchase` (the shop buys from the player) or `rent`. Here the player
starts with an empty purse, so the barrel can only be won by working for it.

```json
{
  "id": "craft.market",
  "presentation": {"voice": "Speak like a market crier.", "media": ["text"]},
  "placements": {
    "craft.cooper": "craft.square",
    "craft.till": "craft.square",
    "craft.barrels": "craft.square",
    "craft.oak": "craft.square",
    "craft.store": "craft.square",
    "craft.purse": "craft.square",
    "craft.hamper": "craft.square"
  },
  "economy": {
    "kinds": [
      {
        "kind": "coin",
        "one": "coin",
        "many": "coins",
        "mass": 5,
        "splits": true,
        "archetypeId": "craft.purse-kind@1"
      },
      {
        "kind": "oak",
        "one": "oak log",
        "many": "oak logs",
        "mass": 40000,
        "splits": true,
        "archetypeId": "craft.oak-kind@1"
      },
      {
        "kind": "barrel",
        "one": "barrel",
        "many": "barrels",
        "mass": 20000,
        "splits": true,
        "archetypeId": "craft.hamper-kind@1"
      }
    ],
    "amounts": {
      "craft.till": {"kind": "coin", "quantity": 5},
      "craft.barrels": {"kind": "barrel", "quantity": 3},
      "craft.store": {"kind": "oak", "quantity": 0},
      "craft.oak": {"kind": "oak", "quantity": 1},
      "craft.purse": {"kind": "coin", "quantity": 0},
      "craft.hamper": {"kind": "barrel", "quantity": 0}
    },
    "shops": {
      "schemaVersion": 1,
      "money": "coin",
      "listings": [{"stockId": "craft.barrels", "tillId": "craft.till", "actorId": "craft.cooper", "unitPrice": 1}],
      "playerOffers": [
        {
          "id": "cut",
          "name": "Cut oak for staves",
          "purpose": "wages",
          "actorId": "craft.cooper",
          "tillId": "craft.till",
          "receiveId": "craft.store",
          "amount": 1
        }
      ]
    }
  },
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "craft.square",
    "spaces": [
      {
        "id": "craft.square",
        "name": "Market square",
        "description": "The cooper has staves to cut and barrels to sell.",
        "exits": []
      }
    ],
    "entities": [
      {
        "id": "craft.cooper",
        "name": "Cooper",
        "article": "the",
        "description": "He pays a coin for cut oak.",
        "manner": {}
      },
      {"id": "craft.till", "name": "till", "article": "the", "description": "The cooper's money box."},
      {"id": "craft.barrels", "name": "barrels", "article": "the", "description": "One coin each."},
      {"id": "craft.store", "name": "oak store", "article": "the", "description": "Where cut oak goes."},
      {"id": "craft.oak", "name": "oak log", "article": "the", "description": "Ready to cut."},
      {"id": "craft.purse", "name": "purse", "article": "the", "description": "Yours, and empty."},
      {"id": "craft.hamper", "name": "hamper", "article": "the", "description": "Room for a barrel."}
    ],
    "mobility": {
      "archetypes": [
        {"id": "craft.oak-kind", "mobility": "world"},
        {"id": "craft.purse-kind", "mobility": "world"},
        {"id": "craft.hamper-kind", "mobility": "world"}
      ],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "craft.market",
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
        "id": "craft.market",
        "name": "A barrel of your own",
        "about": "Earn a coin and buy a barrel.",
        "space": "craft.square",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [{"id": "barrel", "worth": 1, "when": {"is": "amount", "thing": "craft.hamper", "atLeast": 1}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "A barrel of your own",
            "how": "Earn a coin and buy a barrel.",
            "says": "The barrel is yours.",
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

The check finds the wage and the purchase, and reports a rent that would strand the player.

## Let players trade

`trading` in `economy` lets players barter. One makes a `trade-offer`, and nothing moves until the other
answers with `trade-accept`. A game for several players starts on `players`, and the policy's `maximumPlayers` is the
game's `max`. Each of the `starts` hands a player what they have to trade.

```json
{
  "id": "craft.swap",
  "presentation": {"voice": "Talk like a ferry hand in a hurry.", "media": ["text"]},
  "placements": {"craft.purse": "craft.landing", "craft.basket": "craft.landing"},
  "economy": {
    "kinds": [
      {
        "kind": "coin",
        "one": "coin",
        "many": "coins",
        "mass": 5,
        "splits": true,
        "archetypeId": "craft.purse-kind@1"
      },
      {
        "kind": "loaf",
        "one": "loaf",
        "many": "loaves",
        "mass": 400,
        "splits": true,
        "archetypeId": "craft.basket-kind@1"
      }
    ],
    "amounts": {"craft.purse": {"kind": "coin", "quantity": 1}, "craft.basket": {"kind": "loaf", "quantity": 1}},
    "trading": {"schemaVersion": 1}
  },
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "craft.landing",
    "maximumPlayers": 2,
    "spaces": [
      {
        "id": "craft.landing",
        "name": "Ferry landing",
        "description": "The last ferry is loading. There is time for one trade.",
        "exits": []
      }
    ],
    "entities": [
      {"id": "craft.purse", "name": "purse", "article": "the", "description": "One coin, the ferry fare."},
      {"id": "craft.basket", "name": "basket", "article": "the", "description": "One loaf, still warm."}
    ],
    "mobility": {
      "archetypes": [{"id": "craft.purse-kind", "mobility": "world"}, {"id": "craft.basket-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "craft.swap",
          "rules": {
            "pickup": "allow",
            "drop": "deny",
            "moveWithinSpace": "allow",
            "crossSpace": "allow",
            "give": "allow"
          }
        }
      ]
    },
    "games": [
      {
        "id": "craft.swap",
        "name": "A fair swap",
        "about": "One of you has a coin, the other a loaf. Trade before the ferry leaves.",
        "space": "craft.landing",
        "players": {"min": 2, "max": 2},
        "start": {"on": "players"},
        "starts": {
          "allocation": {"by": "order"},
          "initial": [
            {"id": "payer", "amounts": [{"thing": "craft.purse", "quantity": 1}]},
            {"id": "baker", "amounts": [{"thing": "craft.basket", "quantity": 1}]}
          ],
          "late": {"refuse": "The ferry is full."}
        },
        "score": {
          "name": "Merit",
          "points": [{"id": "swap", "worth": 1, "when": {"is": "acted", "act": "trade-accept"}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "A fair swap",
            "how": "Agree on a trade.",
            "says": "You shake hands and board.",
            "result": "win",
            "others": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  }
}
```

Only the player who accepts scores here, so `others` lets both win. The number of possible trades grows fast,
so look for a win with `--search win`. A full check of a trade usually stops at its limit and says so.

## Teach a lesson that opens the way

A `knowHow` entry gates each use in `opens` until the player has learned it, here by reading what `readIn` names.
`facts` holds what is true of a thing, such as its `writing`, `mass` or `material`, sorted by subject and
then fact. Use the status `sealed` for facts you wrote.

```json
{
  "id": "craft.weir",
  "presentation": {"voice": "Whisper like water.", "media": ["text"]},
  "placements": {"craft.bar": "craft.bank", "craft.manual": "craft.bank", "craft.wheel": "craft.bank"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "craft.bank",
    "spaces": [
      {
        "id": "craft.bank",
        "name": "River bank",
        "description": "A sluice wheel stands beside its manual.",
        "exits": []
      }
    ],
    "entities": [
      {
        "id": "craft.manual",
        "name": "manual",
        "article": "the",
        "description": "How to turn the wheel without breaking it."
      },
      {
        "id": "craft.wheel",
        "name": "wheel",
        "article": "the",
        "description": "Stiff, and marked: read first.",
        "targetUses": ["open"],
        "visitorUses": ["open"],
        "heldToolUses": ["open"]
      },
      {
        "id": "craft.bar",
        "name": "bar",
        "article": "the",
        "description": "It fits the wheel.",
        "toolUses": ["open"]
      }
    ],
    "mobility": {
      "archetypes": [{"id": "craft.bar-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "craft.weir",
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
    "knowHow": [
      {
        "id": "sluice",
        "name": "turning the wheel",
        "opens": [{"use": "open", "targetId": "craft.wheel"}],
        "readIn": ["craft.manual"]
      }
    ],
    "games": [
      {
        "id": "craft.weir",
        "name": "The weir",
        "about": "Learn the wheel and open the sluice.",
        "space": "craft.bank",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [{"id": "open", "worth": 1, "when": {"is": "thing-state", "thing": "craft.wheel", "state": "opened"}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "The weir",
            "how": "Learn the wheel and open the sluice.",
            "says": "The river runs.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  },
  "facts": [
    {
      "subject": "craft.manual",
      "fact": "writing",
      "status": "sealed",
      "value": "Lift the bar, then turn the wheel toward the sea."
    }
  ]
}
```

Run `clockgrove pack knowledge --pack text-pack` on any game with something to work out. It lists how each answer can be learned and
marks one that a player can only get from a lie, from someone's mistaken belief or not at all.

## Deal a secret and let a resident decide

`holdings` deals pieces only their holder sees. `needs` can ask for one without naming it to anyone else. Name the
`weather` stream for the deal, because it is the one a text draft has. `residentDecisions` lists what a resident may answer.
With a `model` it chooses, otherwise the `fallback` happens. The check tries every answer, so a win
has to survive whatever the resident says. A setup step in the walkthrough records the answer it met.

```json
{
  "id": "craft.moot",
  "presentation": {"voice": "Keep your voice low.", "media": ["text"]},
  "placements": {"craft.elder": "craft.hall"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "craft.hall",
    "spaces": [
      {
        "id": "craft.hall",
        "name": "Moot hall",
        "description": "A sealed role lies face down for you.",
        "exits": [{"name": "mill", "to": "craft.mill", "lit": true}]
      },
      {
        "id": "craft.mill",
        "name": "Mill",
        "description": "Flour hangs in the air.",
        "exits": [{"name": "hall", "to": "craft.hall", "lit": true}]
      }
    ],
    "entities": [
      {
        "id": "craft.elder",
        "name": "Elder",
        "article": "the",
        "description": "They watch whoever comes in.",
        "manner": {}
      }
    ],
    "holdings": [
      {
        "id": "roles",
        "stream": "weather",
        "pieces": [{"id": "miller", "name": "Miller", "article": "the"}],
        "deal": 1,
        "outside": "nothing",
        "game": "craft.moot"
      }
    ],
    "residentDecisions": [
      {
        "id": "greet",
        "actorId": "craft.elder",
        "spaceId": "craft.hall",
        "when": {"kind": "enter"},
        "choices": [
          {
            "id": "warn",
            "label": "Tell them to read their role",
            "effect": {"kind": "say", "line": "Read your role, then go where it belongs."}
          },
          {"id": "wait", "label": "Stay silent", "effect": {"kind": "quiet"}}
        ],
        "model": {"alias": "resident", "maxCostMicrousd": 1000},
        "fallback": "warn"
      }
    ],
    "games": [
      {
        "id": "craft.moot",
        "name": "Where you belong",
        "about": "Read your role and stand where it belongs.",
        "space": "craft.hall",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [{"id": "home", "worth": 1, "when": {"is": "player-in", "space": "craft.mill"}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "Where you belong",
            "how": "Read your role and stand where it belongs.",
            "says": "You are at home.",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ],
        "needs": [
          {
            "when": {"kind": "moved", "spaceId": "craft.mill"},
            "piece": "miller",
            "refusal": "Only the miller goes there."
          }
        ]
      }
    ]
  }
}
```

## Let parts hold each other up

`structure` says which part `restsOn` or is `joinedTo` another and what it `bears` in grams. Taking the post away brings
the beam and the door down. The world warns the player first.

```json
{
  "id": "craft.barn",
  "presentation": {"voice": "Creak like old timber.", "media": ["text"]},
  "placements": {"craft.post": "craft.yard", "craft.beam": "craft.yard", "craft.door": "craft.yard"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "craft.yard",
    "spaces": [
      {
        "id": "craft.yard",
        "name": "Barn yard",
        "description": "One post holds the beam, and the beam holds the door.",
        "exits": []
      }
    ],
    "entities": [
      {"id": "craft.post", "name": "post", "article": "the", "description": "It carries everything."},
      {"id": "craft.beam", "name": "beam", "article": "the", "description": "It rests on the post."},
      {"id": "craft.door", "name": "door", "article": "the", "description": "It hangs from the beam."}
    ],
    "mobility": {
      "archetypes": [{"id": "craft.post-kind", "mobility": "world"}],
      "acceptsGifts": [],
      "bindings": [
        {
          "policyId": "carry",
          "policyVersion": "1",
          "scopeType": "world",
          "scopeId": "craft.barn",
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
    "structure": [
      {"id": "craft.post", "part": "post", "bears": 400000},
      {"id": "craft.beam", "part": "beam", "bears": 400000, "restsOn": ["craft.post"]},
      {"id": "craft.door", "part": "door", "bears": 100000, "joinedTo": ["craft.beam"]}
    ],
    "games": [
      {
        "id": "craft.barn",
        "name": "Bring it down",
        "about": "Drop the barn door.",
        "space": "craft.yard",
        "players": {"min": 1, "max": 1},
        "start": {"on": "world"},
        "score": {
          "name": "Merit",
          "points": [{"id": "fallen", "worth": 1, "when": {"is": "player-holds", "thing": "craft.post"}}]
        },
        "endings": [
          {
            "id": "done",
            "name": "Bring it down",
            "how": "Drop the barn door.",
            "says": "Timber!",
            "result": "win",
            "when": {"is": "score", "atLeast": 1},
            "world": "stops"
          }
        ]
      }
    ]
  },
  "facts": [
    {"subject": "craft.beam", "fact": "mass", "status": "sealed", "value": 8000},
    {"subject": "craft.beam", "fact": "material", "status": "sealed", "value": "oak"},
    {"subject": "craft.door", "fact": "mass", "status": "sealed", "value": 8000},
    {"subject": "craft.door", "fact": "material", "status": "sealed", "value": "oak"},
    {"subject": "craft.post", "fact": "mass", "status": "sealed", "value": 8000},
    {"subject": "craft.post", "fact": "material", "status": "sealed", "value": "oak"}
  ]
}
```

## Make a world from a seed

When a pack has a [world generator](https://github.com/clockgrove/clockgrove/blob/main/packages/world-pack-sdk/docs/world-generators.md), `clockgrove pack make --pack <directory> --seed <number> --out <new-directory>`
lays it out. The same seed gives the same world. A failed build or check writes nothing.

## Check it as a player would

- **Keep the win.** `clockgrove pack walkthrough --pack text-pack --game <id> --steps '<json>' --save first`
  writes `wins/first.json`. After each edit run `clockgrove pack walkthrough --pack text-pack --win first`.
  It names the step, the act and both sides of the first difference.
- **Play from a test.** The `play` function of `clockgrove/play` starts a pack without a server or a model.
  Act by menu entry or typed words, supply a resident's choice, read refusals with their reasons, undo and start over.
  See [script play](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/script-play.md).
- **Play while you write.** `clockgrove world dev --pack text-pack --record hand.json` keeps what you play. A win by hand
  is saved with `clockgrove world playtest save --pack text-pack --record hand.json`.
- **Cap the spending.** A model key needs `--spend-cap <dollars>`. Get the person's yes to the amount first. Each call prints its cost,
  and [session spend](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#session-spend) reads the total.
- **Let agents try it.** `clockgrove world playtest` plays alone or with `--players`, and records the
  score, refusals and cost. `clockgrove world playtest cost` totals a folder of runs. `clockgrove world playtest compare` sets two sets of runs side by side.
  [Agent playtests](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#agent-playtests) lists the options. The playing agent's own bill is separate, so ask before starting one.
