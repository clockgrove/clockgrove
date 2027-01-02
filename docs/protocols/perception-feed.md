# Persona perception feed

The [scene connection](realtime-projection.md#connection-controls) carries
[perceptions and space descriptions](scene-protocol.md#perceptions-and-space-descriptions)
independently of projection revisions.

After resume the server scans from the current head or the supplied `lastPerceptionCursor`.
It resolves observations against the public journal at the connection's authorized cut, using
the persona's visitor transitions or the caretaker's viewed space. A projection can be shared
across equal audiences. Each socket's feed position and persona stay separate. A change to the
projection audience alone preserves the authorized feed position. A cursor outside the current
persona, view or installed pack scope produces `perception_gap` and starts again at the current
head. A `describe_space` read rechecks membership and
returns the anchor's public description without advancing either stream.

For each `VisitorSpeech` event the feed compares the speaker's recorded room with the
listener's anchor at that sequence. Public speech requires full sound for words or full
sight for gestures at the room origin. Without a physical perception policy, everyone in
the room receives public speech, including the speaker. Visitor movement history also works
without a policy. A whisper’s words reach only the principal, membership and persona of the authorized
recipient transition in that room. Bystanders with full sight see who whispers to whom as a gesture without speech. No words
travel through exits or enter shared projection. Live delivery and replay use the same check.
The listener's current mute list applies to live and replayed visitor words, including
whispers and emotes. Residents still speak for themselves. Physical acts, presence and
names remain visible under the same sight and hearing rules. A muted writer's room or
object description is replaced by its name for this reader.
The speaker comes from event attribution. The feed omits recipient and character witness IDs.

The `visitor-speech@1` resolver uses sight for emotes and sound for words. Whispers use
`direct-target` and public speech uses `space-contents`. Only a `full` perception can carry
`speech`. Its fields are `kind` (`say`, `emote` or `whisper`), `speakerPersonaId` and nonblank
`text` (512 UTF-16 units maximum). Render `speech.text` as a short visitor quote separate
from the server's description.

The socket attachment retains the last scanned position through hibernation. On a new connection,
the SDK supplies its last accepted perception cursor. The server checks its scope and reads
public events from at most the latest 128 journal positions, sending `perception_gap` when the requested history
is truncated. This bound allows twice the projection patch window while keeping replay finite.
A `perception_ack` clears delivered records through that cursor. At most one recovery window
of 128 unacknowledged records can be outstanding before backpressure forces a reconnect.

A full `visitor-hearing@1` caption gives the sound change in the author’s words.
Only the listener who caused it receives `hearingCause` with `act` and `commandId`.

Private `visitor-hearing@1` records use the authorized listener’s full cursor range through
the observed head. A public gap does not truncate those hearings. For a batch containing
hearings, the server stops at the same outstanding limit and resumes from the last sent
cursor after the client acknowledges the page. Each continuation checks authority again
and reads the journal without queueing unsent records on the socket. The attachment marks a
cut page with `morePerceptions`, so after hibernation only that page's acknowledgement resumes
the feed; acknowledging a complete page starts no delivery.

Other players see handling and changes to a flame by the names their own senses
allow. Compare light before and after the act, including a carried flame crossing rooms.
They see a friend write on, bring or answer with a photo or recording, claim, build, make or
name something, tend a plot, handle amounts, trade, hold a thing for someone or call one back.
Whoever such an act names, or whose hands or bag it empties, is told even out of sight.
Undiscovered things stay unnamed, and written words untold.
A player who perceives only the change learns no name. A laden crossing sounds at both
ends and carries from the destination like a noise. In darkness a guest look lists
companions recognised by full local hearing so the guest can whisper to them.
A refusal can quote a change the guest saw that prevented the act, even after a look.
With `changedThings` (public item handles), a guest reads the last witnessed `change`
from the journal still in play without advancing the checkpoint.

When local handling is also heard, the resolver is `visitor-heard-fasten@1`,
`visitor-heard-unfasten@1`, `visitor-heard-force@1` or `visitor-heard-bar@1`.
Only an identified target supplies its public handle or exit name as `targetId`.
A latch heard alone or a distant forcing crash uses `visitor-heard-door@1`
without a target. The server selects the authored effect before delivery.
Only `/effect/<sound key>` or `/silent` may follow the resolver. No suffix
means the default door sound. The next radio turn plays the cue with its caption.

A visitor's recorded use of a thing is heard from its event, live or replayed. A shared guest's
read omits their own.

Transient cues apply only to live delivery and retain their expiration. Whichever delivery first
reads an event on a connected socket carries its live cues, an earlier commit's included. A new
connection's replay carries none for events before its resume.

## Found media

Each accepted `visitor.media` event (see `visitor-anchors.md`) reaches every visitor
in the room where it was played, the player included, who perceives its modality:
`sound` for a recording, `sight` for a photograph or film. Nobody sees in the dark,
except a brought photograph whose rule says it needs no light.
Under an installed perception policy a visitor needs full detail at the room origin.
Media never travels through exits. The frame has resolver `visitor-media@1` and
reason `space-contents`.

`description` holds a caption ("A recording plays:", "A photograph shows:" or "A film
plays:") followed by the text, so a text-only client gets every fact. `targetId` is the
object's public handle as this visitor's senses show it, and is absent while the object
is undiscovered to them. The words still arrive. `media` carries `kind` and `text`.
Only a viewer who may still open this play gets the author's `assetId`. A client plays the author's file by that id, or [opens it](player-media.md#opening-it). Without one, it may make the media from
the text, the object's current state (the room description's `visibleState`) and the
world's reference media. The engine never reads or checks the file. Live delivery and
replay use the same check. A [brought thing](player-media.md#its-words)'s words are read from their
own row when the frame is made and quoted in `description`; once erased, there is no frame.

## Live presence

After resume, send `who_is_here` with no parameters for a fresh roster and live updates on this connection.
The owner counts each connected persona once across sockets and excludes the reader.
Visitors share a room when their current anchors coincide. Roster entries and live
events require full sight under the installed perception policy. Visitors occupy
the room origin. AI inhabitants include living actors with needs, conversational
actors and actors named by the perception policy. The result uses public identifiers and names.

- `who_is_here_result`: an `actors` array of visible others in the current room. Each has
  `id`, `name` and `kind`. An AI has kind `inhabitant`. A person has kind `visitor`, a
  `status` of `active` or `away`, and nonnegative integer `idleMs` since the last action.
- `presence`: `kind` of `visitor`, `id`, `name` and `event` of `arrived`, `left`, `away` or `back`.

The seventh argument to `SceneProjectionClient` receives `SceneWhoIsHereResult` and
`ScenePresence` synchronously. Neither advances the perception cursor. Call `whoIsHere()`
again after reconnect. It reports whether it sent the request.

A visitor starts active on arrival. Five minutes without a successful [visitor](../world-and-play.md#player) action
makes them away, allowing brief pauses to read and type. The next action brings them
back. Reading the roster and acknowledging frames leave the idle clock alone.
Presence changes are ephemeral. They carry no cursor, require no acknowledgement and
are never replayed. Request a fresh roster after reconnecting.
