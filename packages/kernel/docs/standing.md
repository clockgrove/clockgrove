# Standing visitor acts

A joined player sends `visitor.stand` with schema version 1 and one `instruction`.
It replaces the player's previous instruction. Leaving clears it.

| Kind | Fields | When it acts |
| --- | --- | --- |
| follow | personaId | Take the same exit when that player goes from here. Name one other player present. |
| task | task | Repeat listen or touch once per step that advances simulation time. |
| until | time | End at the first step reaching this absolute simulation millisecond, given in decimal text. |
| wait | perception | End on another player's arrival here or a sound change heard here. Use arrival or sound. |
| stop | | End now. |

The first event marked rousing by the pack takes precedence. The visitor body keeps the ending, its reason and the event or command that ended it until replacement. Each response cites the instruction event as its cause. The transaction checks current membership and ordinary visitor rules again. A refusal ends the instruction.

The same step handles both clocks. Responses run in visitor key order and take place during that step. They spend no further clock time and cannot trigger another round. Replay folds recorded facts without running the instructions again.

[word-budget]: # (218)
