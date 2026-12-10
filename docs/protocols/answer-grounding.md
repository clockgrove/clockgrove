# Shared answer grounding contract

`AnswerGrounding` and `decodeAnswerGrounding` provide the shared grounding contract for
`cognitive`, `interpreted`, `canonical`, `inspectable` and `reactive` answers. This additive
contract is the foundation for runtime adoption; conversation messages may carry it as optional `grounding` metadata. Runtime
producer adoption remains a separate integration step.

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
