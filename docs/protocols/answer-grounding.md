# Shared answer grounding contract

`AnswerGrounding` and `decodeAnswerGrounding` provide the shared grounding contract for
`cognitive`, `interpreted`, `canonical`, `inspectable` and `reactive` answers. Conversation messages carry it as `grounding` metadata on every cognitive and interpreted Talk reply. Participant messages and canonical operator explanations carry no transcript grounding.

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

Talk currently emits no structured citations: admitted documents, memories and tool text do not
establish a `journal_event` or `state_fact` citation. Empty citations and `unknown` (scripted or
unavailable-model replies), `uncertain` (model replies), or `withheld` (disclosure withholds evidence)
make that limitation explicit. Interpreted envelopes never expose private cognition. Grounding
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
