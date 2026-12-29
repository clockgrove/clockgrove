# Standing visitor acts

A joined player sends `visitor.stand` with schema version 1 and one `instruction`.
It replaces the player's previous instruction. Leaving clears it.

| Kind | Fields | When it acts |
| --- | --- | --- |
| follow | personaId | Take the same exit when that player goes from here, alone or bearing something with others. Name another player here. |
| lift | personaId, objectId | Agree to lift one thing with a named player when they ask. |
| task | task | Repeat listen or touch once per step that advances simulation time. |
| work | type, payload, optional count and until | Repeat an ordinary act the visitor policy lists in `workActs`. |
| until | time | End at the first step reaching this absolute simulation millisecond, given in decimal text. |
| wait | perception | End on another player's arrival here or a sound change heard here. Use arrival or sound. |
| stop | | End now. |

List ordinary acts with positive durations in `workActs`. Exclude controls, fresh writing and acts that always need confirmation. Send the command type and fields without schemaVersion. Each completion takes the ordinary duration, including work turns. Standing reads use the pack or default duration on either clock. Play must earn that time.

A positive count limits completions. Work stops at `until`, even on a completion deadline. Refusal, urgent hunger or thirst, critical health and exhausted supplies end it. Carried work keeps its deadline across places. The worker privately learns why it stops.

For a two-person lift, name a different persona here and use the same object handle as for an ordinary lift. The agreement binds that player and thing. Both bodies must still be together when the player asks, even if the helper is offline. The world checks the helper's current roles, senses and ability to lift. If they cannot help, the ordinary request awaits an answer. Raising the thing together uses up the agreement.

The first rousing event takes precedence except for automatic follow during absence. The body retains the reason and ending event or command until replacement. Each response cites the instruction event as its cause. The transaction checks current membership and ordinary visitor rules again. A refusal ends the instruction.

On either clock, the step considers instructions in visitor key order. Each successful follower can lead others once in that step. Responses cost no extra time and retain ordinary reactions, schedules and perception. Replay folds recorded facts without rerunning instructions.

[word-budget]: # (400)
