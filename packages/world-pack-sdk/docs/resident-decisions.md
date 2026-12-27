# Resident decisions

This is the pack declaration for a living resident's responses. Runtime support follows in
the living play change. Use a clock with `time` set to `play` and add this field beside
`entities` in a visitor policy with `livingOnly` set to true.

```json
{
  "residentDecisions": [
    {
      "id": "corner",
      "actorId": "port.keeper",
      "spaceId": "port.hall",
      "when": { "kind": "act", "label": "Corner the keeper" },
      "model": { "alias": "resident", "maxCostMicrousd": 500 },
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
a positive integer ceiling in millionths of a US dollar per call. The example ceiling
illustrates the units. A missing or unusable answer selects the fallback.
