# Actions

Send an action as one JSON object, for example `{"kind":"move","exit":"north"}`.
Use public handles for objects. All operands are strings.

| kind | Other fields |
| --- | --- |
| move | exit |
| pickup, drop | objectId |
| put | objectId, containerId |
| use | toolId, targetId, use (strike, pry, open or consume) |
| light, extinguish | target |
| refill | target (the carried light), from (the source's place name, in an expedition) |
| listen, touch | none |
| referee | action (free text), optional toolId, optional targetId |
| talk | characterId, optional topic |
| shove, hush | characterId |
| say | text (at most 1000 characters) |
| whisper | personId, text (at most 1000 characters) |
| give | objectId, characterId |
| wait | none |
| pour | objectId (a carried holder), optional into (a holder or thing within reach) |
| hold | objectId (a carried thing, a lit light say), targetId; with a personId instead, see lift |
| recall | objectId (a game someone joined, at the entry; a cave's home) |
| deposit | objectId (a cave's treasure, at home; `drop` there only sets a thing down) |
| unfasten, fasten | target (an exit here or a thing's handle), optional word (at most 64 characters) |
| force | target, optional toolId (a carried tool; one that pries doubles the push) |
| board, disembark | objectId of a [carrier](../../../packages/simulator/docs/carriers.md) |
| pull, row, ride, drive, tip | objectId of the carrier, exit here |
| brace | objectId (a carried thing), exit (here) |
| teach | knowHow (an id the player holds), to (a person id or character id here) |
| learn | knowHow, from (a character id here) |
| read | objectId (a thing in reach that holds know-how) |
| rest | none (a game with tiredness only) |
| lift, hold | objectId, personId ([together](together.md)) |
| leg-up, steady | exit, personId |
| accept | personId (the visitor who asked), help (`give` for a gift), objectId or exit (as `together` lists the ask) |
| decline | personId (the visitor who asked) |
| let-go | none |
| show, pass | pieceId (one the player holds), personId (a visitor here) |
| play | pieceId |
| hit | toolId (a carried tool), targetId (a thing, or a visitor's person id where harm is allowed) |
| mend | targetId, materialId, toolId |
| bar | objectId, targetId |
| claim | objectId |
| allow | objectId, personId (the visitor the claimer lets damage it) |
| restore | objectId (a broken or burned thing's or fallen part's pack id or name; the starter only; in a cave, a burned thing, any visitor from home, or from anywhere once a game someone joined is won or out of turns) |

The last six play [breakage](../../../packages/simulator/docs/breakage.md): their refusals are the
simulator's codes and reasons. In a game that allows harm, an answer carries `hurt` (`bruised` or
`hurt`) once the player's body is harmed.

Once the [player](../../world-and-play.md#player) is authenticated, every string in a request body, the `Clockgrove-Call` note and
every query value except `actionId` is screened for card numbers and secrets. A hit answers 422
`sensitive-text` with no turn, refusal entry or call record ([sensitive text](../sensitive-text.md)).

After that screen and the body's validation, and before any referee call or store write, text
others will hear waits for the [personal-details](../personal-details.md#private-games) judge: `say`
and `whisper` text and a `talk` topic, in a game with more than one visitor or with a character
where the visitor is. A held act records nothing: no turn, refusal entry, journal entry, perception
or call record, and a keyed act keeps no answer under its `actionId`, so the resend with the ticket
goes ahead. The `actionId` stays reserved while the judge decides: a retry under it meanwhile
answers `duplicate-action`. An `actionId` the game already committed answers `duplicate-action`
without being judged.
Other text, and a `referee` action's text in every game, is judged in the background.

[word-budget]: # (666)
