# Visitor policy

A pack may include one policy resource of type `clockgrove.visitor-policy` with `schemaVersion`
1. The author chooses which places and descriptions visitors can see.

- `spaces` lists records with `id`, `name`, `description`, `exits` and optional `denyEntry`.
  Each exit has a local `name` and a `to` ID in this list. Names match exactly and must be
  unique within the space. A return journey needs its own exit.
- `entrySpaceId` names a listed space open to visitors. A space with a `denyEntry` message
  remains visible as a destination, but visitors cannot enter it. Write the reason for them.
- `entities` lists public `id`, `name` and `description` records. Use current world placement
  to determine which described actors are present.

All strings are nonempty and trimmed. IDs are unique within each list and must identify exactly
one manifest space or actor respectively, including across versions. Pack validation refuses
ambiguous references and invalid routes with `INVALID_POLICY`, and a second policy with
`DUPLICATE_POLICY`. Read a decoded installed resource with `parseVisitorPolicy`.

## Event descriptions

Optional `eventPhrasing` lists records with a unique event `type` and plain English `text`.
For example, `{"type":"containment.removed","text":"{actor} drops {target} in {space}."}`
uses the public names above. Use `{actorDescription}`, `{targetDescription}` and
`{spaceDescription}` for the corresponding short descriptions. Other fields and unmatched
braces are invalid. Substitution happens once, so braces in a name remain literal.

Pass the final detail level after privacy checks to `describePerception(policy, event)`.
Reduced descriptions depend only on the modality. At full detail, missing public names
use neutral words. Without a matching phrase the description gives the event type and
participants. To bound repeated substitutions, a caption longer than 4096 UTF-16 code
units falls back to that generic description. If both names cannot fit, keep the
actor’s name if possible, otherwise the target’s, using neutral words for oversized
names. If the type leaves too little room for even neutral words, replace it with
“An event” and apply the same name choices again.
