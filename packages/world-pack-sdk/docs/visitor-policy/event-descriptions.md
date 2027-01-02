# Event descriptions

Optional `eventPhrasing` lists records with a unique event `type` and plain English `text`.
For example, `{"type":"containment.removed","text":"{actor} drops {target} in {space}."}`
uses the [public names](../visitors.md). Use `{actorDescription}`, `{targetDescription}` and
`{spaceDescription}` for the corresponding short descriptions. Other fields and unmatched
braces are invalid. Substitution happens once, so braces in a name remain literal.

Pass the final detail level after privacy checks to `describePerception(policy, event)`.
Reduced descriptions depend only on the modality. At full detail, missing public names
use neutral words. For a player, pass `true` as the third argument. Players get plain
sentences for unphrased events and “Something happened.” if a caption exceeds the limit.
By default an unphrased event without a built-in description gives its type and participants. To bound repeated substitutions, a caption longer than 4096 UTF-16 code
units falls back to that generic description. If both names cannot fit, keep the
actor’s name if possible, otherwise the target’s, using neutral words for oversized
names. If the type leaves too little room for even neutral words, replace it with
“An event” and apply the same name choices again.
