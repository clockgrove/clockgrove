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
| `claim` | What is said, available when asked |
| `words` | The source in the speaker's words, available when asked: `Bettany Crake told me` |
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
  visitor, are told by whoever said them. A resident remembers answering a visitor, but that
  episode gives the speaker no evidence for the answer. A listener who recognizes the resident
  and hears the answer can name the resident as the teller. Other words addressed to another
  character are only heard.
- A belief about a [deed](../../packages/kernel/docs/deeds.md) gives the source it holds. Marks are a guess.
- A [guess](../../packages/kernel/docs/guesses.md) names each belief it came from, at the revision it
  came from, and how the speaker knows that. A ground its disclosure policy withholds is left out.
- Any other belief gives the episode of its newest evidence. A revision that consolidation or upkeep
  made is no evidence, because a model may have decided it.
- What the speaker perceives during the turn is seen, at the revision the reply is grounded on. A tool
  result or an ingested source is told, by that tool or source.
- A line its pack's author wrote is sent as written and always has a source, its own `script`, told by
  `pack-author`. In words: "I've always known it."
- A memory whose records don't say how it is known has no source, and isn't said.

A model never says how the speaker knows. It answers with an ordered list of sentences, each with its text
and the key of the record it rests on, or no key when it says nothing of the world
(`apps/runtime/src/reply-claims.ts`):

1. A sentence whose key names no record the speaker was given is dropped.
2. One judge call reads the sentences left, with the text of each cited record. It goes through the world's
   model gateway, with a deadline, a cost ceiling and a place in the world's
   [usage](usage.md). Sentences and records are passed as data. It gives each sentence a verdict:

   | Verdict | Meaning | Sent |
   | --- | --- | --- |
   | `supported` | Its record says this, in any words | Yes, as phrased |
   | `unsupported` | Its record doesn't say this, or gives another person, thing, place or deed | No |
   | `no_claim` | It says nothing of the world | Yes |
   | `unsourced` | It says something of the world and names no record | No |

   The space's budgets and admission hook are asked for it apart, while the reply's own call is held.

3. With nothing left, the reply is `I don't know.`
4. With no judge, or one that fails, is refused or is late, nothing the model phrased is sent. The
   reply uses only speakable memories or perceived labels from the cited records. With nothing
   safe to say, the character answers `I don't know.`

Ordinary `text` contains the speaker's words. Neither the model path nor scripted recall appends
the evidence in `sources`. The runtime retains the member's tool citation. Internal identifiers,
versions and raw scene lines stay out of speech. An object fallback uses its perceived label,
and a whole-scene fallback uses the other perceived entities’ labels, one claim each. A supported answer can itself say who told the speaker or what they saw.

The verdicts are kept once with the turn, as a `private_cognition` artifact.

"How do you know?" and its usual wordings are answered from the `sources` of the last reply in the
session that had any, with no model call, whether models are on or off. That answer keeps the claims it
explains, so asking again explains them again.

A guest's talk is aloud, and only so much of a reply is said. The reply is cut after the last sentence that
fits whole, never by looking for words, and only the sentences said are kept, with their sources. The turn
keeps their number, `spoken_sentences`: 0 when its command was refused, as nothing of it was then heard. It
also keeps, for each line, how many claims are said in full by its end (`spoken_claims`). A claim was heard
once the lines journaled so far reach its end, so one whose line an interruption left unsaid isn't explained.
An ordinary question gives the model those sources too, unless the speaker's `retrievalScopes` leave out `session`.

`sources` quotes the reply, so it is a `conversation` artifact beside the reply's own and is never in a
row. It is erased with the run's other artifacts, the verdicts among them, when a memory the reply used, or one
behind a source it repeated, is forgotten or its media deleted. A replay or retry returns the same words and sources, and calls no model.

A reply [said aloud](guest-talk.md) puts a source in the journaled line only when the character
actually says its words, as in an explanation. Then the line carries the claim, source words
and `way`. The conversation keeps all its sources for replay and `play_why` regardless. It leaves out the `tellerId`. `saidIn` names the earlier lines that said some of it, by event id, and `endsClaim` says that this line said the rest of the claim.

## Hearing a memory

For a remembered sound the same judge distinguishes a supported sentence that itself
identifies the sound in any language from one that leaves its kind unclear. Both count
as `supported`. Only the former carries `memory`. Scripted and fallback answers omit it.
It names
the witness, effect, duration in milliseconds, distance in exits and compass bearing when
known. The perception fixes these when the event happens. A later move or change of exits
doesn't change them. No maker, target, room or private recording goes with the cue.

After an opted-in game ends, each character in a player's knowledge review can carry
`sounds`, those cues with their simulation millisecond `at` up to the ending.
