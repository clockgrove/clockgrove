# Resident decisions

This is the pack declaration for a living resident's responses. It works with `own`,
`play` and `either` clocks. Elapsed time alone never triggers a response. Add this field beside
`entities` in a visitor policy with `livingOnly` set to true.

```json
{
  "residentDecisions": [
    {
      "id": "corner",
      "actorId": "port.keeper",
      "spaceId": "port.hall",
      "when": { "kind": "act", "label": "Corner the keeper" },
      "model": { "alias": "resident", "maxCostMicrousd": 1000 },
      "choices": [
        { "id": "flee", "label": "Run outside", "effect": { "kind": "go", "exit": "outside" } },
        { "id": "bluff", "label": "Bluff", "effect": { "kind": "say", "line": "I have the key." } },
        { "id": "wait", "label": "Stay silent", "effect": { "kind": "quiet" } }
      ],
      "fallback": "wait"
    }
  ]
}
```

Name a placed visitor entity with needs or a conversation mode. The room is where the
encounter can happen, even if the resident starts elsewhere. Use a distinct point id and
a distinct act label per room (ignoring case). For a visitor arriving in the room, use
`"when": { "kind": "enter" }` instead. Each room allows one arrival point.

Give at least two choices with distinct ids. The act label is for players. Choice labels
are instructions for the resident, so include only what they know. A line is literal
speech. A move names a local exit within the same place and grants no right of passage.
Choose a speech or silence id as the fallback so it remains possible with every door shut.

Omit `model` for the fallback alone. Otherwise name a configured model alias and set
a positive integer ceiling in millionths of a US dollar per call. The example matches the gateway’s default per-call reservation. A smaller ceiling
can refuse the call before dispatch. A missing or unusable answer selects the fallback.

Joining or moving into the room triggers an arrival if the resident sees or hears it.
An act requires the visitor to recognize the resident and the resident to see the gesture.
Use the offered `{ "kind": "encounter", "label": "Corner the keeper" }` as the
`action` of `visitor.commons`. In the client, send `{ kind: "commons", action }`. Like an emote, it takes no time by default. The
response happens with it. The model gets the perceived
trigger, the choice labels and the resident's own newest memories that fit, with
labels in place of player names and ids. It selects a response and a motive. If the exit is blocked the fallback applies.

Inspect the command with operator evidence access to read the `visitor.decision` event
for the resident, trigger, point, choice and reason. The scene feed carries a call or
departure to those who perceived it. Replay applies the recorded effects directly.

A resident seated in a game leaves the same private event for each move: the game, phase,
moves offered, the one it took and `modelStatus`. That is `picked` for a model's choice,
`off`, `budget`, `unavailable` or `invalid` when its fallback played, and `rule` when no
model was asked. A model knows the players only as `visitor 1`, `visitor 2` and so on.

A choice can carry the optional `cue` value `trust` or `doubt` when the act
shows the visitor trust or reluctance to confide. Only the visitor who prompted
the act and perceived it in full gets those words from `play_why`. Silence
has no visible act. Leave the cue out for a private motive.
