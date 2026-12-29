# Standing visitor acts

A joined player sends `visitor.stand` with schema version 1 and one `instruction`.
It replaces the player's previous instruction. Leaving clears it.

| Kind | Fields | When it acts |
| --- | --- | --- |
| follow | personaId | Take the same exit when that player goes from here, alone or bearing something with others. Name one other player present. |
| lift | personaId, objectId | Agree to lift one thing with a named player when they ask. |
| task | task | Repeat listen or touch once per step that advances simulation time. |
| work | type, payload, optional count and until | Repeat an ordinary act the visitor policy lists in `workActs`. |
| until | time | End at the first step reaching this absolute simulation millisecond, given in decimal text. |
| wait | perception | End on another player's arrival here or a sound change heard here. Use arrival or sound. |
| stop | | End now. |

List ordinary acts with positive durations in `workActs`. Controls, writing that needs freshly held words, and acts that always require confirmation are ineligible. Standing reads use the declared or default duration on either clock. Send the visitor command type and its fields without schemaVersion. Work wakes after each ordinary duration, including a running world’s work turn. Play must earn that time. A positive count limits completions. The absolute millisecond string until stops work even if a completion falls exactly then. A refusal, exhausted supply, urgent hunger or thirst, critical health or leaving required things behind ends work.

For a two-person lift, name a different persona here and use the same object handle as for an ordinary lift. The agreement binds that player and thing. Both bodies must still be together when the player asks, even if the helper is offline. The world checks the helper's current roles, senses and ability to lift. If they cannot help, the ordinary request awaits an answer. Raising the thing together uses up the agreement.

The first rousing event takes precedence except for automatic follow during absence. The body retains the reason and ending event or command until replacement. Each response cites the instruction event as its cause. The transaction checks current membership and ordinary visitor rules again. A refusal ends the instruction.

The same step handles both clocks. Responses run in visitor key order and take place during that step. Each does all that the act does by hand: its reactions are sent, its schedule changes kept and residents perceive it. Responses spend no further clock time. A successful follower can lead the next follower once in the same step. Replay folds recorded facts without running the instructions again.

[word-budget]: # (400)
