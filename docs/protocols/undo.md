# Undo in a private world

In a [private world](private-worlds.md) a player may take back their last act
([the words used here](../world-and-play.md)). The world goes back to just before it and goes on from
there on a new line of its history. The journal is never rewritten: what was taken back stays in it,
out of play. A town has no undo.

The act is a `visitor.commons` command: `{ kind: "undo" }`, `{ kind: "undo-agree", undoId }` or
`{ kind: "undo-decline", undoId }`. Guests send it with
[`play_undo`](mcp/play/play_undo.md#taking-back-an-act).

[word-budget]: # (88)

## Saved points

In a private world, use `shared_commons` or the same `visitor.commons` action with
`kind: "undo-save"`. Each player has one point. Saving again asks first (`replace-saved-point`).
Send `undo-replace` with that `undoId` to replace it, or leave it alone.

`undo-return` goes back to your point. Everyone playing must agree, even friends who did nothing
since. Answer as for undo. The question shows `undo.saved: true`. Returning keeps the point and
the undo history leading up to it. Going further back removes any point you pass.

A save holds the undo window and subsequent changes in PostgreSQL until replaced, passed,
erased with the world or ended by an irreversible change. Saving takes no turn.

[word-budget]: # (138)

## What goes back

The point is the moment before the caller's last act. Everything the world did since goes back with
it: what others did, what characters learned and said, and the time that passed. What a guest
says to a character is one act with the answer to those very words. Coming in and leaving are no acts to take back, but whoever came or left since the point must agree. Who came since then comes in again with the invitation. A hundred acts are
kept to go back through (decision: twice the fifty a player is promised). Coming, leaving and a round's settling don't count among them.

Undo is recorded as `visitor.commons` with the fact `undone` (`acts`, `players`, `kept`, `engine`), then
`ClockPolicyChanged` with the reason `Undo`: a clock that runs goes on from the restored moment, and one that
[moves with play](time-with-play.md) waits there. An undo takes no time,
and whoever was still busy with an act it took back is free again. What anyone sent since the point and still has
[waiting](runtime-world-commands.md#a-players-time-in-a-running-town) is never done: a look's `acts` lists
it as refused, `taken-back`. What was sent before it still waits. A player who died may take back what killed them. A place that had to slow down stays slow. The
revision and the journal's sequence only grow, so a cursor, a cache or a connected scene that asks for
what is newer stays right. A scene resumed across an undo gets a snapshot.

All of a world's [places](places.md#when-an-act-is-taken-back) go back together, to the same point, in one
transaction. Every act and conversation turn in a private world takes the world's undo lock before any
place's, shared, and an undo takes it alone, so each is done before an undo or after it.
A walk and its arrival are one act, including everything carried. When the answer puts its caller in
another place, `undone.spaceId` names the membership room there and guest play returns its token.

[word-budget]: # (148)

## What undo keeps

A [stance subject](../../packages/kernel/docs/stances.md) marked `"undo": "kept"` stays closed to
the group after a false claim. The reply names it. Replay applies the `undone` fact at the character's restored place
or on arrival if travelling. A true claim can reopen it.

A [game's](../../packages/domain/docs/games.md) points marked `"undo": "kept"` stay with the player
who had them, such as hints counted against them. They are carried in the `undone` fact, so replay
gives them again (in another place the fact travels with its clock change), and the answer names them in `undone.kept` and its text. Points had in a game that
goes back with its start are given when the player starts that game again. The engine keeps what was
spent on models and done outside the world since the point: the fact counts it in
`engine: { modelCalls, sent }`, and the player is told. `sent` counts the effects begun and the
[news](world-news.md) delivered since then.

[word-budget]: # (58)

## With several players

An undo reaches back over others' acts only when each player with an act after the point has agreed.
Until then the answer is `agreement-needed` with `undoId` and `waiting`, the personas still to agree,
and everyone's look shows `undo: { undoId, askedBy, needsYou }`. A yes covers the acts there were when
it was said: whoever acts after must say it again. No timer and no silence counts as a yes. The last
yes takes the acts back. Each player appears once under their persona in the room of the reply
when they have one there. One no ends the question.

In a [sealed round](../../packages/domain/docs/sealed-rounds.md) nobody learns who gave orders. So a player whose
only act since is orders given or taken back must agree too, but neither `waiting` nor the fact's `players` names them,
and either may be empty. When the act to take back is such orders itself, a look leaves out `askedBy`. Settling
does everyone's orders: whoever had given some must agree before a settled round goes back. An undo moves no `deadline`, so a round or turn whose time has passed since ends at once.

[word-budget]: # (87)

## Refusals

| Code | When |
| --- | --- |
| `not-private` | The world is a town. |
| `world-goes-on` | Its time runs on its own and [anyone](private-worlds.md) may enter. |
| `nothing-to-undo` | The caller has no act left to take back. |
| `agreement-needed`, `undo-declined`, `no-such-undo` | See above. |
| `previewed` | A [preview](preview.md) was made of the world since the point. |

[word-budget]: # (70)

## Reading what was taken back

`clockgrove.events` is the journal in play; the table under it, `clockgrove.journal_events`, is the
whole record. An act, a replay, a [bundle](../runbooks/journal-replay.md#replay-bundle) and a feed read the first. [Why](living-yard-observation.md) and the
owner's journal page read the second, and mark what was taken back `takenBack: true`.
`clockgrove.taken_back` holds the stretches; undos in a row share one, so reads stay as quick.

[word-budget]: # (63)

## Every store of a world

`apps/runtime/test/undo-stores.postgres.test.ts` checks that these lists cover every world table.

A restored table follows its dependencies in `undo_stores()` and gets the three
`undo_` triggers. `NOT clockgrove.taking_back()` stands first in the `WHEN` of every other trigger
on it. All are in `db/schema/30_undo.sql` or beside the table.

**Goes back.** Each write to one of these keeps what the row held (`undo_images`), for a world that has
an undo line. An undo puts the first image after the point back. Rows a taken-back act had added to a
record move whole to `taken_back_rows`, which no role reads directly; deleting media erases what
derives from it there too, and nothing else: a document's versions lose only the lines that came of it, followed
within the stretch they were set aside in.

- State, visitors and the clock: `partition_states`, `partition_state_rows`, `partition_cognition`.
  Visitors, their standing instructions, what they hold, private pieces and the decks they came from, offers and
  trades, stances and closed subjects, pursuits, clashes, and games with the accounts given in them are in the
  state. How far each player's own time has got is in the clock.
- Schedules: `partition_schedules`.
- Beliefs and memories: `cognitive_events`, `cognitive_search`, `cognitive_embeddings`, `actor_beliefs`,
  `actor_relationships`, `consolidation_jobs`, `consolidation_wake_inputs`, `graph_nodes`,
  `graph_edges`, `graph_evidence`, `graph_claims`, `graph_proposals`, `graph_proposal_decisions`.
- Notebooks and what characters took from them: `document_change_sets`, `actor_documents`,
  `actor_document_versions`, `actor_policy_bindings`, `actor_policy_retirements`.
- What characters are busy with: `actor_processes`, `actor_process_segments`,
  `actor_activation_policies`, `actor_activations`.
- Perceptions and feeds: `perception_cursors`.
- Rule firings: `rule_firings`, `rule_pass_cursors`. A firing's id names the line, so the same firing on
  the new one is another. One made before the act whose command ran after it waits again under a new id, and its
  command runs anew. A pass over rules or perceptions that an undo overtakes records nothing, and a
  firing set aside runs no command.
- Guides shared and read in a Talk: `field_guide_operations`. A guide read in a Talk taken back teaches nothing.
- Conversations: `conversation_sessions`. One the undo reaches into is closed with its words kept, and
  the next Talk starts afresh. It cannot be opened again, and a turn there does nothing more, also when its
  player had archived it before the undo. An answer still coming to words that were taken back is never said: the
  Talk gets `reply: null`, and so does the same Talk sent again. A prompt put together before an undo is put
  together again before a model reads it.
- Media: `media_writings`. A moderator still reads the words taken back.

**Follows by being derived or cut.** `snapshots` and `snapshot_cognition` that hold taken-back events are
deleted, `retrieval_cache` is emptied, the thread in `channel_bindings` of a closed conversation is
freed for the next one, the old one getting a new name. An `event_dispatches` row of a taken-back act that still
waits is settled, and one whose answer in another place was taken back waits again; only an undo may clear its
`consumed_at`. The `waiting_acts` sent since the point are settled, whoever sent them.
A photo or recording whose arrival was taken back leaves the search index at the next check (`media_search_items`).
`timeline_partitions` and `streams` hold the head, which only grows; `member_feed_cursors` is a place in
it. A place's memory of its state is dropped when the line moves on.

**Stays: the record.** `journal_events`, `authority_decisions` and `command_receipts` with their
`decision_cognition_reads`, `decision_utility_inputs`, `decision_calls` and `decision_call_recoveries`; what was
said, in `conversation_messages`, `conversation_turns`, `conversation_turn_fibers`, `conversation_participants`,
`context_manifests`, `turn_memory_selections`, `agent_runs`, `run_steps`, `actor_reply_shadow`, `wake_triage`,
`world_offers` and `offer_presentations`; the notes of undo itself, in `undo_lines`, `undo_points`,
`undo_images`, `undo_requests`, `taken_back` and `taken_back_rows`.
The private map keeps observations from discarded play in `earlier_places`.
Undo keeps player replies in `hint_requests` and the town’s spoiler decisions in `hint_rulings`.

**Stays: done outside the world.** Undo keeps [app reports](runs.md#living-client-reports) of calls already made,
including Storyteller receipts, in `living_reports`. Their optional text stays separately protected in
`living_report_words`.
Model calls and costs include `model_calls`, `feature_model_calls`,
`model_breaker_transitions`, `usage_events`, `usage_reservations`, `usage_tallies`, `usage_budgets`,
`usage_webhooks`, `usage_admission_hooks`, `referee_budgets`, `rerun_budgets`, `pilot_turn_budgets`,
`pilot_world_budgets`. Undo keeps finished files and attempt records in `world_media` so it cannot
trigger another automatic charge for the same moment.

[News](world-news.md) counts once a post of it succeeded; any other loses the
taken-back events: `member_news_signals`, `member_news_places`, `member_news_addresses`. Effects sent: `deliveries`, `delivery_consent`,
`delivery_sink_receipts`, `model_delivery_heads`, `effect_intents`, `effect_attempts`, `effect_approvals`,
`effect_resolutions`, `mcp_installations`, `mcp_bindings`, `mcp_read_admissions`,
`mcp_read_retry_refusals`, `mcp_read_switches`, `mcp_read_turn_budgets`. Files and documents brought in:
`media_desk_items`, `media_desk_consents`, `media_desk_tickets`, `media_desk_gone`, `media_deletions`,
`media_forgettings`, `media_forgotten_runs`, `artifact_references`, `artifact_data_keys`,
`artifact_tombstones`, `ingestion_requests`, `ingestion_events`, `ingestion_chunks`,
`ingestion_deletions`, `embedding_routes`, `embedding_sweeps`. Asking to delete media ends undo to before
that moment, so nothing erased comes back.

Player writing for later worlds at a [game's ending](../../packages/domain/docs/game-carryover.md):
`game_writings`. Later worlds hold copies and town moderators may already be reading it.
An ending taken back takes no new writing. When the players reach an
ending again and write once more, the new writing takes the old one's place among the recent ones, so undoing
and writing again never crowds out what others left.

Each player's picture and sound settings stay in `turn_choices` until changed. `world_media` keeps finished files
and attempt costs. Each file belongs to one player and one moment. The world rechecks access before delivery.

**Stays: people and operators.** `world_memberships`, `member_news`, `actor_mutes`, `actor_mute_changes`,
`moderation_cases`, `moderation_case_audit`, `moderation_case_evidence`, `moderation_case_grants`,
`moderation_case_keys`, `moderation_case_widenings`, `moderation_eval_labels`,
`moderation_eval_label_settings`, `moderation_legal_holds`, `moderation_shadow`, `principal_sanctions`,
`principal_sanction_journal`, `principal_sanction_statements`, `visitor_reviews`,
`visitor_moderator_actions`, `visitor_moderation_settings`, `inspector_accesses`,
`runtime_operator_actions`, `owner_placements`, `world_modes`, `clock_admissions`.

**Stays: the world's birth and its previews.** `worlds`, `timelines`, `fork_points`, `fork_row_changes`, `fork_manifests`, `changesets`,
`compiled_policy_artifacts`, `authoring_workflows`, `preview_activity_receipts`,
`preview_installation_denials`, `preview_model_binding_denials`, `kept_worlds`, `world_invitations`,
`pack_installations`, `provisioning_cases`, `world_birth_states`, `birth_state_sections`,
`birth_space_state`, `birth_schedules`, `birth_random_streams`, `birth_cognitive_seed_refs`.

[word-budget]: # (467)
