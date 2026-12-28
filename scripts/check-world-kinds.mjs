// One world, however it is entered (issue 2165): every place in db/schema and in the packages' and
// apps' source that tells one kind of world from another is listed below with its reason, and a place
// missing from the list, or listed and gone, fails. There are two such differences. A `branch`
// timeline is a what-if copy of a world. A private world is a world with a `live` timeline, exactly as
// a town is, and a `kept_worlds` row that says who may enter and when it was last played. So a test for `live`
// treats a private world as a town. No listed place decides an act or stores one another way: the
// packages that decide may hold no such test, and nothing that reads a private world's row or a
// watcher's standing may write an act. `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { sourceFiles } from "./check-browser-tests.mjs";

// The private-game engine in packages/simulator keeps its games outside a world and is being retired.
const SOURCE = /^(?:apps|packages)\/(?!simulator\/)[^/]+\/src\/.+\.ts$/u;
/** Where an act is decided: the same rules for every world, so no test of its kind. */
const DECIDES = /^packages\/(?:contracts|domain|kernel|world-pack-sdk)\//u;
const PRIVATE =
  /\b(?:kept_worlds|invited_players|world_invitations|world_unattended|governing_scope|governing_world|town_world_id|townWorldId|world-watcher|isWorldWatcher|refuseWatcher|world-overseer|isWorldOnlooker|refuseOnlooker|watchedFrom|guest_watched_from|oversee|unattended|mayRest|mayHaveRested|liveThrough|privateWorlds|guestWorld|tokenScope|townGuest)\b|\.watching\b|\bidentity\.town\b/u;
const BRANCH_SQL = /'(?:live|branch)'/u;
const BRANCH_TS =
  /\bkind\s*(?:=|<>|IS (?:NOT )?DISTINCT FROM)\s*'(?:live|branch)'|["'`]branch:|\b(?:kind|timelineKind)\)? [!=]== "(?:live|branch)"|\?\.kind [!=]== "(?:live|branch)"|"live" \| "branch"/u;
// A world's birth sets out its empty places, and its expiry deletes everything it had; neither is an act.
const STORES_ACT =
  /(?:INSERT INTO|UPDATE) clockgrove\.(?:authority_decisions|command_receipts|events|event_dispatches|partition_states)\b/u;
const OBJECT =
  /^\s*(?:CREATE|ALTER) (?:OR REPLACE |UNIQUE |CONSTRAINT )*(?:FUNCTION|INDEX|POLICY|TABLE(?: ONLY)?|TRIGGER|VIEW) (?:clockgrove\w*\.)?(\w+)/u;

/** Each reason, and the places it covers, one with two differences under both: a schema object as `<file>:<name>`, or a source file. */
export const WORLD_KINDS = [
  [
    "An inspecting owner lists only live private worlds started from their town.",
    [
      "db/schema/37_owner_worlds.sql:kept_worlds_town_idx",
      "db/schema/37_owner_worlds.sql:owner_worlds",
    ],
  ],
  [
    "A game's voluntary writing goes only to later private worlds from the same town and pack.",
    [
      "db/schema/31_game_carryover.sql:freeze_game_writings",
      "db/schema/31_game_carryover.sql:game_writing_offers",
      "db/schema/31_game_carryover.sql:game_writings_at_birth",
      "db/schema/31_game_carryover.sql:kept_worlds",
      "db/schema/31_game_carryover.sql:leave_game_writing",
      "db/schema/31_game_carryover.sql:read_game_writings",
    ],
  ],
  [
    "A timeline is live or a what-if branch, and only a branch has a parent, a fork record and an archive time.",
    [
      "db/schema/01_tenancy.sql:timelines",
      "db/schema/02_authority.sql:timeline_fork_writer",
      "db/schema/03_journal.sql:fork_manifest_writer",
      "db/schema/03_journal.sql:guard_timeline_fork",
      "db/schema/03_journal.sql:timelines_fork_manifest_required",
      "db/schema/37_historical_forks.sql:keep_fork_input",
      "db/schema/37_historical_forks.sql:keep_fork_row",
      "db/schema/37_historical_forks.sql:queue_fork_point",
      "packages/application/src/timeline-forks.ts",
      "packages/persistence/src/postgres-timeline-branches.ts",
      "packages/persistence/src/postgres-timeline-forks.ts",
    ],
  ],
  [
    "A branch is bounded: how many a world has, how many events each may append, whether its operator has stopped it, and when it is archived and deleted.",
    [
      "db/schema/03_journal.sql:admit_preview_activity",
      "db/schema/03_journal.sql:archive_physical_branch",
      "db/schema/03_journal.sql:begin_command",
      "db/schema/03_journal.sql:count_branch_events",
      "db/schema/03_journal.sql:due_physical_branch_retirement",
      "db/schema/03_journal.sql:limit_branches",
      "db/schema/03_journal.sql:retiring_physical_branch",
      "db/schema/03_journal.sql:set_preview_activity",
      "db/schema/03_journal.sql:timelines_branch_limit",
      "db/schema/09_graph.sql:retire_physical_branch",
      "db/schema/18_authoring_workflows.sql:archive_authoring_branch",
      "packages/persistence/src/postgres-world-owner.ts",
    ],
  ],
  [
    "Membership of a branch is inherited from the timeline it was forked from, so it is looked up another way.",
    [
      "apps/runtime/src/cloudflare-adapters.ts",
      "apps/runtime/src/cloudflare-entry.ts",
      "apps/runtime/src/routes/groups/conversations.ts",
      "apps/runtime/src/routes/groups/residents.ts",
      "apps/runtime/src/trusted-composition.ts",
      "db/schema/01_tenancy.sql:observable_world_readiness",
      "db/schema/01_tenancy.sql:observable_world_scopes",
      "db/schema/03_journal.sql:caller_membership_stamp",
      "db/schema/03_journal.sql:physical_branch_member",
      "db/schema/03_journal.sql:physical_membership_scope_is_addressable",
      "db/schema/03_journal.sql:placed_visitor_roles",
      "db/schema/03_journal.sql:visitor_authorized",
      "db/schema/10_conversations.sql:conversation_membership_scope_is_active",
      "db/schema/10_conversations.sql:runtime_personality_scene_authorized",
      "packages/persistence/src/authority-readers.ts",
    ],
  ],
  [
    "A branch reads its parent's history up to the fork, and hides what the live world has since deleted.",
    ["apps/runtime/src/observation.ts", "apps/runtime/src/scene-perception-history.ts"],
  ],
  [
    "A branch's clock is moved by whoever studies it, so no alarm or batch of a live world's place takes it.",
    [
      "db/schema/03_journal.sql:commit_place_batch",
      "db/schema/04_partitions.sql:resolve_ready_clock_principal",
      "db/schema/04_partitions.sql:snapshot_due_partitions",
      "packages/persistence/src/postgres-place-journal.ts",
    ],
  ],
  [
    "The same command decides on a branch, without the live world's follow-up work: no model turn is queued and its feed is told which timeline it is.",
    ["packages/application/src/journal.ts", "packages/persistence/src/postgres-world-command.ts"],
  ],
  [
    "Nothing leaves a branch for the outside world: no effect, delivery or connected tool.",
    [
      "db/schema/10_conversations.sql:guard_delivery_sink",
      "db/schema/11_effects.sql:guard_effect_approval",
      "db/schema/11_effects.sql:guard_effect_intent",
      "db/schema/11_effects.sql:guard_preview_effect_dispatch",
      "db/schema/12_mcp.sql:authorize_installation_credential",
      "db/schema/30_news_signals.sql:register_member_news_address",
      "packages/persistence/src/postgres-approved-effects.ts",
      "packages/persistence/src/postgres-deliveries.ts",
      "packages/persistence/src/postgres-effects.ts",
      "packages/persistence/src/postgres-mcp-admission.ts",
    ],
  ],
  [
    "A branch's model calls come from its own allowance, not the world's budget.",
    [
      "db/schema/10_conversations.sql:dispatch_memory_selection",
      "db/schema/10_conversations.sql:memory_recall_state",
      "db/schema/13_usage.sql:admit_space_usage",
      "db/schema/13_usage.sql:admit_usage",
      "db/schema/13_usage.sql:capture_usage_admission",
      "db/schema/13_usage.sql:due_usage_webhooks",
      "db/schema/22_referee.sql:configure_referee",
      "db/schema/22_referee.sql:reserve_referee_model_call_result",
      "packages/persistence/src/postgres-usage-webhooks.ts",
    ],
  ],
  [
    "Background thinking, scoring and imports run for live worlds only: a branch is studied, not lived in.",
    [
      "apps/runtime/src/belief-check-shadow.ts",
      "apps/runtime/src/consolidation.ts",
      "apps/runtime/src/external-observations.ts",
      "apps/runtime/src/perceptions.ts",
      "apps/runtime/src/qualification-demo.ts",
      "apps/runtime/src/salience-scoring.ts",
      "db/schema/15_embeddings.sql:next_embedding_sweeps",
      "packages/persistence/src/postgres-actor-documents.ts",
    ],
  ],
  [
    "Authoring tries a change on a branch and applies it to the live world.",
    [
      "apps/runtime/src/research.ts",
      "db/schema/08_cognition.sql:policy_counterfactual_preview",
      "db/schema/08_cognition.sql:utility_counterfactual_preview",
      "db/schema/13_usage.sql:require_paired_fixture",
      "db/schema/16_changesets.sql:branch_changeset_readiness",
      "db/schema/16_changesets.sql:changeset_author",
      "db/schema/16_changesets.sql:lock_preview_pair_author",
      "db/schema/17_promotions.sql:check_transfer_promotion",
    ],
  ],
  [
    "Private world entry, invitations and removal follow the entry rule and current group leader.",
    [
      "apps/runtime/src/private-worlds.ts",
      "apps/runtime/src/routes/groups/looking.ts",
      "apps/runtime/src/routes/groups/privateworlds.ts",
      "db/schema/02_authority.sql:admit_world_guest",
      "db/schema/28_world_entry.sql:copy_town_membership",
      "db/schema/28_world_entry.sql:enter_world",
      "db/schema/28_world_entry.sql:invite_to_world",
      "db/schema/28_world_entry.sql:kept_worlds",
      "db/schema/28_world_entry.sql:open_world",
      "db/schema/28_world_entry.sql:remove_player",
      "db/schema/28_world_entry.sql:world_invitations",
      "db/schema/28_world_entry.sql:world_leader",
      "db/schema/35_player_worlds.sql:player_worlds",
      "packages/application/src/world-start.ts",
    ],
  ],
  [
    "Only players in a world closed to strangers can confirm personal details.",
    [
      "apps/runtime/src/world-commands.ts",
      "db/schema/28_world_entry.sql:invited_players",
      "db/schema/30_world_act_preparation.sql:prepare_world_act",
      "packages/persistence/src/postgres-world-act.ts",
    ],
  ],
  [
    "Only a private world can go back (issue 2172): a town's time is everyone's. Its undo asks for no more than that it is private and, while its clock runs, who may enter; the undo itself is an act like any other.",
    [
      "db/schema/30_undo.sql:open_undo_line",
      "db/schema/30_undo.sql:kept_worlds_undo_line",
      "db/schema/30_undo.sql:undo_is_everyones",
    ],
  ],
  [
    "A world started for one person has nobody else whose acts could be news to them.",
    ["db/schema/29_member_news.sql:hold_member_news"],
  ],
  [
    "A guest is a guest of the town, and their token may name a private world it plays in: every call and every keyed act is then that world's, and nobody is admitted to the town again.",
    ["apps/runtime/src/guest-tools/private-world.ts", "apps/runtime/src/private-games.ts"],
  ],
  [
    "A watcher was let in to perceive, not to act: they stand at the pack's entry place and hold no right to command. Nor does an owner of the town who oversees a private world uninvited, and neither may talk there.",
    [
      "apps/runtime/src/cloudflare-entry.ts",
      "apps/runtime/src/guest-perceptions.ts",
      "apps/runtime/src/guest-tools/families/sensing.ts",
      "apps/runtime/src/guest-tools/look-acts.ts",
      "apps/runtime/src/guest-tools/play-08-recap.ts",
      "apps/runtime/src/guest-tools/shared-join.ts",
      "apps/runtime/src/routes/groups/conversations.ts",
      "apps/runtime/src/routes/groups/deliveries.ts",
      "apps/runtime/src/routes/groups/media.ts",
      "apps/runtime/src/routes/groups/saying.ts",
      "apps/runtime/src/routes/visitor-read.ts",
      "apps/runtime/src/scene-perceptions.ts",
      "apps/runtime/src/turn-recollections.ts",
      "apps/runtime/src/worker.ts",
      "db/schema/28_world_entry.sql:member_feed_cursors",
      "packages/persistence/src/postgres-feed-cursors.ts",
      "packages/persistence/src/postgres-visitors.ts",
    ],
  ],
  [
    "A private world's clock rests while nobody is there, and catches up when someone comes; and only a private world may stop with its game.",
    [
      "apps/runtime/src/cloudflare-adapters.ts",
      "apps/runtime/src/cloudflare-entry.ts",
      "apps/runtime/src/world-commands.ts",
      "db/schema/28_world_entry.sql:world_unattended",
      "packages/persistence/src/postgres-kept-worlds.ts",
    ],
  ],
  [
    "An operator's limits are set once, for the town, and hold in the private worlds started from it: budgets, the spend hook, a pause and the moderation terms.",
    [
      "db/schema/01_tenancy.sql:world_mode",
      "db/schema/13_usage.sql:set_usage_budget",
      "db/schema/13_usage.sql:settle_space_usage",
      "db/schema/13_usage.sql:usage_admission_lock",
      "db/schema/13_usage.sql:usage_budget_refusal",
      "db/schema/13_usage.sql:usage_budget_snapshots",
      "db/schema/21_visitor_moderation.sql:configure_visitor_moderation",
      "db/schema/28_world_entry.sql:governing_scope",
      "db/schema/28_world_entry.sql:governing_world",
      "db/schema/38_hint_requests.sql:claim_hint",
      "db/schema/38_hint_requests.sql:record_hint",
      "db/schema/38_world_media.sql:begin_world_media",
    ],
  ],
  [
    "A confirmed private restart transfers each player's observed rooms from the live timeline.",
    ["db/schema/39_visitor_maps.sql:keep_restarted_places"],
  ],
  [
    "A person may keep so many worlds, and one left alone for the operator's number of days is deleted whole.",
    [
      "db/schema/27_kept_worlds.sql:admit_world",
      "db/schema/27_kept_worlds.sql:configure_world_starts",
      "db/schema/27_kept_worlds.sql:delete_kept_worlds",
      "db/schema/27_kept_worlds.sql:expire_idle_worlds",
      "db/schema/27_kept_worlds.sql:expiring_worlds",
      "db/schema/27_kept_worlds.sql:kept_worlds",
      "db/schema/27_kept_worlds.sql:kept_worlds_idle_idx",
      "db/schema/27_kept_worlds.sql:kept_worlds_person_idx",
      "db/schema/27_kept_worlds.sql:mark_world_played",
      "db/schema/34_world_lifecycle.sql:change_kept_world",
      "db/schema/34_world_lifecycle.sql:kept_worlds",
      "db/schema/34_world_lifecycle.sql:my_kept_worlds",
      "db/schema/39_media_retention.sql:media_expires_with_world",
    ],
  ],
];

/** Every place that tests a world's kind, and what is wrong with it or with the list. */
export function worldKindProblems(files, reasons) {
  const problems = [];
  const found = new Set();
  const listed = reasons.flatMap(([, places]) => places);
  for (const [file, source] of files) {
    const sql = file.endsWith(".sql");
    const lines = new Map();
    let place = file;
    for (const line of source.split("\n")) {
      if (/^\s*(?:--|\/\/|\/?\*)/u.test(line)) continue;
      const object = sql && OBJECT.exec(line);
      if (object) place = `${file}:${object[1]}`;
      lines.set(place, `${lines.get(place) ?? ""}${line.replace(/\bRETURN 'live'/gu, "")}\n`);
    }
    for (const [name, text] of lines) {
      const isPrivate = PRIVATE.test(text);
      if (!isPrivate && !(sql ? BRANCH_SQL : BRANCH_TS).test(text)) continue;
      found.add(name);
      if (DECIDES.test(name))
        problems.push(`${name}: decides acts, so it may not test a world's kind`);
      else if (!listed.includes(name))
        problems.push(`${name}: tests a world's kind; list it with its reason`);
      if (isPrivate && STORES_ACT.test(text))
        problems.push(`${name}: stores an act and tells a private world from a town`);
    }
  }
  for (const name of new Set(listed))
    if (!found.has(name)) problems.push(`${name}: listed, but tests no world's kind`);
  for (const [reason, places] of reasons)
    if (new Set(places).size !== places.length) problems.push(`${reason}: lists a place twice`);
  return problems;
}

export async function checkWorldKinds(root) {
  // Negative control: an unlisted test, a test where acts are decided, a private world's own way to
  // store an act and a stale entry are refused; a listed test and a comment are not.
  assert.deepEqual(
    worldKindProblems(
      [
        ["db/schema/a.sql", "CREATE FUNCTION clockgrove.one() AS $$\n  WHERE kind = 'live'"],
        ["db/schema/b.sql", "CREATE FUNCTION clockgrove.two() AS $$\n -- 'live'\n  kept_worlds"],
        [
          "db/schema/c.sql",
          "CREATE FUNCTION clockgrove.three()\n  kept_worlds; INSERT INTO clockgrove.events",
        ],
        ["packages/kernel/src/d.ts", 'if (timelineId.startsWith("branch:"))'],
        ["apps/runtime/src/e.ts", "if (same(identity.town, identity.scope)) admit();"],
      ],
      [["why", ["db/schema/a.sql:one", "db/schema/c.sql:three", "gone.ts"]]],
    ),
    [
      "db/schema/b.sql:two: tests a world's kind; list it with its reason",
      "db/schema/c.sql:three: stores an act and tells a private world from a town",
      "packages/kernel/src/d.ts: decides acts, so it may not test a world's kind",
      "apps/runtime/src/e.ts: tests a world's kind; list it with its reason",
      "gone.ts: listed, but tests no world's kind",
    ],
    "world kinds negative control",
  );
  const schema = path.join(root, "db/schema");
  const names = (await readdir(schema)).filter((name) => name.endsWith(".sql")).sort();
  const files = [
    ...(await Promise.all(
      names.map(async (name) => [
        `db/schema/${name}`,
        await readFile(path.join(schema, name), "utf8"),
      ]),
    )),
    ...(await sourceFiles(root, (file) => SOURCE.test(file))),
  ];
  const problems = worldKindProblems(files, WORLD_KINDS);
  assert.deepEqual(problems, [], problems.join("\n"));
  const places = new Set(WORLD_KINDS.flatMap(([, listed]) => listed)).size;
  console.log(
    `world kinds: ${places} places tell one kind of world from another, each with a reason`,
  );
}
