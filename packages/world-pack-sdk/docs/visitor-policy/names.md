# Names in sentences

Read each space or entity name in a sentence. If the player should see “You lit the
lantern.”, keep the name `lantern` and set `"article": "the"`. Choose the word that fits,
such as `"a"`, `"an"` or `"some"`. When the name reads naturally alone, set `"proper": true`.
This includes names like Marta and deliberately bare words like pebbles or water.
Never give both fields.

With neither field, play uses the bare name. The pack check lists such entities together
under `MISSING_ARTICLE`, showing the first in a sample sentence. The finding is advisory.
Looks carry the declaration beside the name, including known destinations. Witnesses use
it when naming what they saw.

A character whose name is proper:

```json
{ "id": "beacon.keeper", "name": "Marta", "proper": true, "description": "The keeper." }
```

A thing whose name takes an article:

```json
{ "id": "beacon.lantern", "name": "lantern", "article": "a", "description": "A brass lantern." }
```
