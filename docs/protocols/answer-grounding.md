# Shared answer grounding contract

`AnswerGrounding` and `decodeAnswerGrounding` provide the shared grounding contract for
`cognitive`, `interpreted`, `canonical`, `inspectable` and `reactive` answers. Conversation messages carry it as `grounding` metadata on every cognitive and interpreted Talk reply. Participant messages and canonical operator explanations carry no transcript grounding.

A cognitive or interpreted reply also carries `sources` when it says anything about the world: see
[how a speaker knows](#how-a-speaker-knows).

The envelope requires `mode`, a decimal `groundedRevision`, `citations`, `uncertainty`
(`none`, `uncertain`, `unknown` or `withheld`), and `sessionScope` (the browser `scope` and a
`sessionId`, null outside a conversation). Citations identify a `journal_event` by `eventId`
or a `state_fact` by `objectId`, `path` and decimal `revision`; each declares `privacyClass`.
The decoder rejects missing fields, unknown fields and interpreted private-cognition citations.
An empty citation list explicitly represents no cited evidence. Cognitive answers may remain
uncertain or withhold evidence. A citation is not permission to read it; the producing runtime
must resolve inspection citations against admitted journal events or state facts under the
existing reader ceiling. Decoding identifiers alone does not establish that resolution.

Transcript grounding must match the message voice and session ID. Participant messages do not
carry answer grounding. Canonical operator explanations cannot carry grounding as actor transcript
entries. The complete envelope decoder also applies to nested message grounding.

Talk checkpoints grounding with its reply on the existing [turn](../world-and-play.md#words-with-no-special-meaning) fiber and appends that metadata
with the immutable message. Replays, reads and retries return the stored envelope. The captured
partition revision at context assembly anchors scripted or unavailable-model replies (zero when the partition has no physical state yet); a model
step replaces it with the exact scene revision supplied to that step, even if the world advances
before the reply commits. This is not the session message count. Session scope records the
session's opening space, independently of the reader's current space.

Talk emits no `citations`: admitted documents, memories and tool text do not
establish a `journal_event` or `state_fact` citation. How the speaker knows what it says is in `sources`. Empty citations and `unknown` (scripted or
unavailable-model replies), `uncertain` (model replies), or `withheld` (disclosure withholds evidence)
make that limitation explicit. Interpreted envelopes never cite private cognition; their `sources` tell only how the speaker knows what it said. Grounding
changes neither context admission nor reader ceilings and grants no evidence access.

Entity inspection carries required grounding on `EntitySelection`. Its inspectable or reactive
mode describes a physical read rather than character speech; the `entity` state-fact citation
resolves to the returned canonical entity at the selected revision. Derived values remain
explicitly non-canonical. Recorded Why carries canonical grounding with journal-event citations
taken only from its admitted command view. Neither read appends a conversation message. A Why
without a retained projection reports revision zero and unknown uncertainty.

Canonical Talk returns the typed `canonical_talk_use_why` refusal before writing any message or
turn. Canonical explanations are produced only by Why with its canonical envelope; Talk never
invokes Why or returns an operator-attributed message.

## How a speaker knows

`sources` holds one entry for each thing a reply says about the world. It is absent when the reply
says nothing of the world.

| Member | Meaning |
| --- | --- |
| `claim` | What is said, as the reply says it |
| `words` | The source in the speaker's words, as the reply says it: `Bettany Crake told me` |
| `how` | The source as data, below |
| `parts` | The parts of a deed known another way: `{part,how}`, `part` one of `who`, `what`, `whose`, `where` or `sound` |
| `record` | What holds the source: `{kind,id,revision}`, `kind` one of `belief`, `episode`, `scene`, `source`, `tool` or `script` |

`how` is one of:

| `way` | Meaning |
| --- | --- |
| `saw`, `heard`, `touched`, `smelled` | The speaker perceived it by that sense |
| `told` | `tellerId` told it |
| `guessed` | It guessed it from each of `from`: `{text,how?}` |

`unknownWho` is true when the speaker doesn't know who was behind it: "I heard it and did not see who
it was".

The source is read from the speaker's own records (`packages/contracts/src/how-known.ts`):

- An episode gives the sense of its perception. Words said to the speaker, or that it caught from a
  visitor, are told by whoever said them. Words said to another character are only heard.
- A belief about a [deed](../../packages/kernel/docs/deeds.md) gives the source it holds. Marks are a guess.
- A [guess](../../packages/kernel/docs/guesses.md) names each belief it came from, at the revision it
  came from, and how the speaker knows that. A ground its disclosure policy withholds is left out.
- Any other belief gives the episode of its newest evidence. A revision that consolidation or upkeep
  made is no evidence, because a model may have decided it.
- What the speaker perceives during the turn is seen, at the revision the reply is grounded on. A tool
  result or an ingested source is told, by that tool or source.
- A line its pack's author wrote is sent as written, and is told by `pack-author`: "The one who wrote my
  part told me". Its record is the speaker's own `script`.
- A memory whose records don't say how it is known has no source, and isn't said.

A model never says how the speaker knows. It puts each thing it says of the world in `claims`, with the
key of a record from its prompt, and the runtime adds the words. A sentence that cites a tool
result is a claim too, held to that result. The runtime sends:

- a claim that says what its record says, in the record's words and order. It may leave out where, whose
  or to whom, and call anyone it names by any name the speaker has for them, or by "someone". It may
  not name who did what its record gives to someone unknown. Questions, and beliefs the speaker no
  longer holds, support no claim;
- a sentence outside `claims` that is known to say nothing of the world: a greeting, a courtesy, an
  offer, a question, or that it doesn't know (`packages/contracts/src/small-talk.ts`).

Everything else is left out, however true. With nothing left, the reply is `I don't know.` The check
reads English words.

"How do you know?" and its usual wordings are answered from the `sources` of the last reply in the
session that had any, with no model call, whether models are on or off. A reply that nobody heard, because its command
was refused or its line was cut short, is not counted for what was left unsaid. An ordinary question gives the model
those sources too, unless the speaker's `retrievalScopes` leave out `session`.

`sources` quotes the reply, so it is a `conversation` artifact beside the reply's own and is never in a
row. It is erased with the run's other artifacts when a memory the reply used, or one
behind a source it repeated, is forgotten or its media deleted. A replay or retry returns the same words and sources.
