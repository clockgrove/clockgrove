import {
  type DeclaredRule,
  decodeCanonicalNode,
  encodeCanonicalNode,
  evaluateRuleTransition,
  JournalRouteNotFoundError,
  nextContinuationCommandId,
  type PhysicalReplayEvent,
  perceivedRuleCause,
  plainValue,
  type RuleFiringCommand,
  RuleFiringTakenBackError,
  replayToSequence,
  ruleChanges,
  ruleTransition,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldCommandResult,
  type WorldPartitionScope,
  watchesThing,
} from "@clockgrove/application";
import {
  type CommandId,
  decodeOpaqueId,
  decodeRuleFiringId,
  exactKeys,
  nonNegativeInteger,
  record,
} from "@clockgrove/contracts";
import { physicalWorldState, type WorldState, withoutSealed } from "@clockgrove/domain";
import {
  type RuleCooldownEntry,
  type RuleHeldGroup,
  type RuleSuppression,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import {
  type PlaceActGroup,
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  type PostgreSqlPlaceJournal,
  PostgreSqlRuleFiringStore,
  PostgreSqlRuleReplayReader,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

import { installedPerceptionPolicy } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";

/** Events read per page while gathering the next command's transition (partition replay's page). */
const RULE_PASS_PAGE = 2_000n;
/** Pending firings a pass resumes before it evaluates the next transition. */
const RULE_PASS_PENDING = 64;
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);

// A live head (or replay snapshot) includes facts recorded only by private sense and holding events.
function ruleState(state: WorldState): WorldState {
  const {
    privateHoldings: _hands,
    quoteRevisions: _quotes,
    visitors,
    games,
    ...world
  } = physicalWorldState(state);
  const publicGames = games && withoutSealed(games);
  return {
    ...world,
    ...(visitors && {
      visitors: visitors.map(
        ({ touchFinds: _touch, felt: _felt, coverId: _cover, activity: _activity, ...body }) => ({
          ...body,
          discoveries: [],
        }),
      ),
    }),
    ...(publicGames && {
      games: {
        ...publicGames,
        open: publicGames.open.map(({ assignments: _starts, ...game }) => game),
      },
    }),
  };
}

function authoredAtCut(events: readonly unknown[]) {
  return events.map(
    (event) =>
      (
        plainValue(decodeCanonicalNode(event as never)) as {
          payload: import("@clockgrove/domain").AuthoredRuleChange;
        }
      ).payload,
  );
}

function effectiveRules(
  packRules: readonly DeclaredRule[],
  changes: readonly import("@clockgrove/domain").AuthoredRuleChange[],
) {
  const effective = new Map(changes.map((change) => [change.ruleId, change.rule]));
  return [
    ...packRules.filter((rule) => !effective.has(rule.id)),
    ...Array.from(effective.values()).flatMap((rule) => (rule ? [rule] : [])),
  ];
}

function changedMaterials({ type, payload }: { readonly type: string; readonly payload: unknown }) {
  if (type !== "elements.changed") return false;
  const { kernelEvent } = payload as { kernelEvent: Parameters<typeof decodeCanonicalNode>[0] };
  const event = plainValue(decodeCanonicalNode(kernelEvent)) as {
    payload: { changes: readonly unknown[] };
  };
  return event.payload.changes.length > 0;
}

/** A preview can only stop a stretch. The committed pass owns evidence and dispatch.
 * With no cooldowns, depth or suppression even a suppressed trigger ends the stretch. */
export function quietPlayedRules(
  client: PostgreSqlClient,
  authorization: import("@clockgrove/application").RuntimeAuthorizationContext,
  scope: RuntimeScope,
): NonNullable<PlaceActGroup["quiet"]> {
  const reader = new PostgreSqlRuleReplayReader(
    client,
    authorization,
    scope.worldId,
    "perceptions",
  );
  let rules: DeclaredRule[] | undefined;
  return (pack, authored, before, from, through, drafts, commandId) => {
    rules ??= effectiveRules(
      pack.resources
        .filter((r) => r.kind === "rules")
        .map((r) => decodeResource(r.content, r.path) as DeclaredRule),
      authoredAtCut(authored ?? []),
    );
    // Something burned, dried or spilled: whoever is there answers it before time goes on.
    if (drafts.some(changedMaterials)) return false;
    if (!rules.length) return true;
    const events = drafts
      .map((draft, index) => ({
        ...draft,
        commandId,
        partitionSequence: before.coveredHeadSequence + BigInt(index + 1),
      }))
      .filter((event) => reader.carriesPayload(event));
    const changes = ruleChanges(events);
    // Event and schedule triggers can be checked without replaying the command.
    let needsState = false;
    for (const rule of rules) {
      const { trigger } = rule as import("@clockgrove/domain").RuleDefinition;
      if (trigger.kind === "event") {
        if (
          changes.kernelEvents.some(
            ({ event }) =>
              event.type === trigger.eventType && event.schemaVersion === trigger.eventVersion,
          )
        )
          return false;
      } else if (trigger.kind === "schedule") {
        const { everyMs, offsetMs } = trigger;
        const next = offsetMs + (from < offsetMs ? 0n : (from - offsetMs) / everyMs + 1n) * everyMs;
        if (next <= through) return false;
      } else needsState = true;
    }
    if (!needsState) return true;
    const perception = rules.some((rule) => rule.trigger.kind === "perception")
      ? installedPerceptionPolicy(pack)
      : undefined;
    const transition = ruleTransition(
      changes,
      ruleState(before.document.state),
      rules,
      perception,
      undefined,
    );
    if (!transition) return true;
    return (
      evaluateRuleTransition(transition, {
        line: scope.timelineId,
        commandId,
        depth: 0,
        carried: undefined,
        advance: true,
        holdEnd: false,
        suppression: undefined,
        cooldowns: [],
      }).firings.length === 0
    );
  };
}

/** The durable partition cut delivered by a commit or read during paused-clock recovery. */
export interface RulePassTarget {
  readonly transition?: ReturnType<typeof PostgreSqlPlaceJournal.transition>;
  readonly result?: unknown;
  readonly scope: WorldPartitionScope;
  readonly partitionSequence: bigint;
}

/** The replayed state at a partition's rule cursor, as a pass that moved the cursor left it. */
export interface RulePassState {
  readonly scope: WorldPartitionScope;
  /** The line of history it is of: an undo leaves the state at the same sequence another. */
  readonly line: string;
  readonly packHash: string;
  readonly coveredSequence: bigint;
  readonly state: WorldState;
  readonly carry?: Readonly<Record<string, unknown>>;
  /** The policy its characters perceive by, in a world where one's rule waits on a perception. */
  readonly perception?: WorldPerceptionPolicy;
}

/** What the post-commit pass needs of its owner: submitting a rule command, and test seams. */
export interface RulePassOwner {
  /** Submits a firing's command through the ordinary command path; a retry finds its receipt. */
  submit(scope: RuntimeScope, firing: RuleFiringCommand): Promise<WorldCommandResult>;
  /** Runs after a firing's command is decided and before the firing is settled. */
  beforeSettle?(): Promise<void>;
  /**
   * Kept by the owner between its passes: the state the last pass reached at the cursor it recorded.
   * A pass whose cursor is that sequence starts from it; any other pass replays from the latest
   * snapshot or the birth, and a pass that moved the cursor replaces it.
   */
  readonly reached?: { state?: RulePassState };
}

interface HeldTransition {
  readonly group: RuleHeldGroup;
  readonly nextCommandId: CommandId;
  /** Causal depth of the command that opened the continuation. */
  readonly depth: number;
  /** First event in the most recent nonempty chunk, scoped to this partition. */
  readonly cutoffPartitionSequence: bigint;
  /** The first chunk pins authored rules across a continued transition. */
  readonly ruleCutoffPartitionSequence: bigint;
}

function decodeHeldTransition(node: unknown): HeldTransition {
  const held = record(plainValue(decodeCanonicalNode(node)), "held");
  exactKeys(
    held,
    ["group", "nextCommandId", "depth", "cutoffPartitionSequence", "ruleCutoffPartitionSequence"],
    [],
    "held",
  );
  const { cutoffPartitionSequence, ruleCutoffPartitionSequence } = held;
  if (
    typeof cutoffPartitionSequence !== "bigint" ||
    typeof ruleCutoffPartitionSequence !== "bigint" ||
    ruleCutoffPartitionSequence < 1n ||
    ruleCutoffPartitionSequence > cutoffPartitionSequence
  )
    throw new TypeError("invalid rule continuation cutoff");
  const group = record(held.group, "held.group");
  if (!Array.isArray(group.events)) throw new TypeError("invalid held rule events");
  return {
    group: group as RuleHeldGroup,
    nextCommandId: decodeOpaqueId(held.nextCommandId, "CommandId"),
    depth: nonNegativeInteger(held.depth, "held.depth"),
    cutoffPartitionSequence,
    ruleCutoffPartitionSequence,
  };
}

interface CarriedRuleDepth {
  readonly at: bigint;
  readonly depth: number;
}

/**
 * The post-commit rule pass (issue 526), run as the world's system principal outside the command's
 * transaction, after `recordCommittedPerceptions`'s pattern. It first resumes the partition's pending
 * firings: each resubmits its command under the request ID its firing ID derives, which finds the
 * first attempt's receipt, and is settled from it. It then evaluates the pack's rules over the next
 * committed command after its cursor, one command per pass: it records every firing (emitting, or
 * suppressed by a control, depth, fanout or cooldown) and moves the cursor in one transaction, then submits each
 * emitting firing's command in order and settles the firing. A pass that fails leaves the cursor or the
 * pending firings for the next pass. It resolves `continue: true` after a full pending page or while
 * the cursor trails the delivered command's events after a pass that moved it.
 */
export async function recordCommittedRuleFirings(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  target: RulePassTarget,
  owner: RulePassOwner,
  hostEnabled = true,
): Promise<{ readonly continue: boolean }> {
  const { tenantId, worldId, timelineId, partitionId } = target.scope;
  const scope = { tenantId, worldId, timelineId, partitionId };
  const to = target.partitionSequence;
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const store = new PostgreSqlRuleFiringStore(client);
  const reached = (sequence: bigint, packHash: string | undefined) => {
    const kept = owner.reached?.state;
    return kept !== undefined &&
      kept.coveredSequence === sequence &&
      kept.packHash === packHash &&
      kept.line === line &&
      kept.scope.tenantId === tenantId &&
      kept.scope.worldId === worldId &&
      kept.scope.timelineId === timelineId &&
      kept.scope.partitionId === partitionId
      ? kept
      : undefined;
  };
  const reach = (state: Omit<RulePassState, "scope" | "line" | "coveredSequence">) => {
    if (owner.reached !== undefined)
      owner.reached.state = { ...state, scope, line, coveredSequence: through };
  };

  // A batch can have committed several acts before this pass runs. Use the preceding
  // pass's carry only for the exact next transition on that same line.
  const delivered = target.transition;
  const first = delivered?.events[0];
  const prior = first && first.partitionSequence - 1n;
  const saved = delivered?.facts.cursor;
  const previous = owner.reached?.state;
  const fresh = saved ? BigInt(saved.covered) : 0n;
  const local =
    previous &&
    previous.line === delivered?.line &&
    previous.scope.partitionId === partitionId &&
    previous.scope.timelineId === timelineId &&
    previous.scope.worldId === worldId &&
    previous.scope.tenantId === tenantId &&
    previous.coveredSequence === prior &&
    fresh < prior
      ? previous.carry
      : undefined;
  const basis = fresh === prior ? (saved?.carry ?? {}) : local;
  const live =
    delivered?.pack &&
    basis &&
    !basis.held &&
    delivered.events.at(-1)?.partitionSequence === to &&
    !delivered.facts.changes &&
    !delivered.facts.pending
      ? delivered
      : undefined;
  let space: RuntimeScope | undefined = live
    ? { tenantId, worldId, timelineId, spaceId: decodeOpaqueId(live.spaceId, "SpaceId") }
    : undefined;
  /** Runs a firing's command and settles it; what the pass answers when it can't go on from there. */
  const run = async (firing: RuleFiringCommand) => {
    if (space === undefined) {
      const spaceId = await store.spaceOf(authorization, scope);
      if (spaceId === undefined) throw new Error("the rule pass's partition has no space");
      space = { tenantId, worldId, timelineId, spaceId: decodeOpaqueId(spaceId, "SpaceId") };
    }
    try {
      const decided = await owner.submit(space, firing);
      return await settle(firing.firingId, decided.outcome === "rejected", decided.value);
    } catch (error) {
      // The undo's own commit brings the next pass, which starts from the world gone back to.
      if (error instanceof RuleFiringTakenBackError) return { continue: false };
      throw error;
    }
  };
  /**
   * A firing no longer pending was settled by another pass, or an undo took its command back and it
   * waits again under another ID. The pass starts over, so that what waits runs in its order.
   */
  const settle = async (firingId: string, rejected: boolean, value: unknown) => {
    await owner.beforeSettle?.();
    const stored = value as {
      readonly refusal?: { readonly code?: unknown };
      readonly reasonCode?: unknown;
    } | null;
    const reason = String(stored?.refusal?.code ?? stored?.reasonCode ?? "refused");
    const settled = await store.settle(
      authorization,
      tenantId,
      firingId,
      rejected ? "refused" : "committed",
      rejected ? reason : null,
    );
    return settled ? undefined : { continue: true };
  };
  // A pending firing's command may have been decided before its pass stopped: its receipt, found by
  // the request ID the firing ID derives, settles it without a second submission.
  const pendingPage =
    hostEnabled && !live ? await store.pending(authorization, scope, RULE_PASS_PENDING) : [];
  for (const pending of pendingPage) {
    const { receipt } = pending;
    if (receipt !== undefined) {
      const over = await settle(pending.firingId, receipt.status === "rejected", receipt.result);
      if (over) return over;
      continue;
    }
    const intent = pending.intent as { commandType: string; command: unknown };
    const over = await run({
      firingId: decodeRuleFiringId(pending.firingId),
      triggerCommandId: decodeOpaqueId(pending.triggerCommandId, "CommandId"),
      commandType: intent.commandType,
      payload: plainValue(decodeCanonicalNode(intent.command as never)) as Record<string, unknown>,
      ...(pending.trigger.perceived !== undefined && {
        perceived: perceivedRuleCause(pending.trigger.perceived as Record<string, unknown>),
      }),
    });
    if (over) return over;
  }
  if (pendingPage.length === RULE_PASS_PENDING) return { continue: true };

  // Before anything the pass goes by is read: what it then records holds only while the world is on this line.
  const { line, cursor: stored } = live
    ? { line: live.line, cursor: { coveredSequence: prior!, carry: basis! } }
    : await store.start(authorization, scope);
  const { branch, authored: hasAuthoredRules } = live
    ? { branch: undefined, authored: !!live.facts.authored }
    : await new PostgreSqlBranchTimelines(client, {
        artifacts,
        decodeResource,
      }).ruleSources(authorization, scope);
  const cursor = stored ?? branch?.cursor ?? { coveredSequence: 0n, carry: {} };
  const { carry, coveredSequence: covered } = cursor;
  const kept = carry.held === undefined ? undefined : decodeHeldTransition(carry.held);
  const nextReceipt = kept && (await store.chunkReceipt(authorization, scope, kept.nextCommandId));
  // An undo may have brought the chunk back to run again, under an ID of its line.
  const held = kept && nextReceipt ? { ...kept, nextCommandId: nextReceipt.commandId } : kept;
  const nextValue =
    nextReceipt?.status === "committed"
      ? (nextReceipt.result as { readonly complete?: boolean; readonly eventCount?: number })
      : undefined;
  // Empty chunks are represented only by their receipts. Read them in order before advancing
  // past the held group, even when a later command has already delivered its events.
  const emptyChunk = nextValue?.eventCount === 0 ? held : undefined;
  if (covered >= to && emptyChunk === undefined) return { continue: false };

  // The installed pack's rules (its content hash is the replay's); a pack without rules has no rows.
  const installedOf = (kind: "rules" | "policies") =>
    new PostgreSqlWorldOwnerReader(client)
      .installedResources(authorization, { tenantId, worldId, timelineId } as never, kind)
      .catch((error: unknown) => {
        if (error instanceof JournalRouteNotFoundError) return undefined;
        throw error;
      });
  const installed = live
    ? {
        contentHash: live.before.packContentHash!,
        resources: live.pack!.resources.filter((r) => r.kind === "rules"),
      }
    : await installedOf("rules");
  const packRules = (installed?.resources ?? []).map((resource) =>
    decodeResource(resource.content, resource.path),
  ) as DeclaredRule[];
  const answersPerception = ({ trigger }: DeclaredRule) => trigger.kind === "perception";
  // Whether a character's rules may wait on what it perceives: only then are perceptions worked out
  // here, and the words of a room read, for whoever may answer them.
  const answers = hasAuthoredRules || packRules.some(answersPerception);

  // The next command's events: the run of events after the cursor that share its command ID.
  const events = new PostgreSqlRuleReplayReader(
    client,
    authorization,
    scope.worldId,
    answers ? "perceptions" : "rules",
  );
  const partition = { tenantId, timelineId, partitionId };
  const command: PhysicalReplayEvent[] =
    live?.events.filter((event) => events.carriesPayload(event)) ?? [];
  for (
    let from = covered + 1n;
    !live && emptyChunk === undefined && from <= to;
    from += RULE_PASS_PAGE
  ) {
    const end = from + RULE_PASS_PAGE - 1n < to ? from + RULE_PASS_PAGE - 1n : to;
    const page = await events.readPartition(partition, { from, to: end });
    const first = command[0] ?? page[0];
    const run = page.findIndex((event) => event.commandId !== first?.commandId);
    command.push(...(run === -1 ? page : page.slice(0, run)));
    // An empty page is a range that an undo took back: the next command is past it.
    if (run !== -1) break;
  }
  const head = command[0];
  const commandId = emptyChunk?.nextCommandId ?? head?.commandId;
  const through = live ? to : (command.at(-1)?.partitionSequence ?? (emptyChunk ? covered : to));
  const changes = ruleChanges(command);
  const { kernelEvents, visitorChanges, handled, visiting, afterCommand } = changes;
  // Rules read the acts of visitors only as what a character perceived of them, or by what became of a thing.
  const passOver = async (
    kept: Pick<RulePassState, "packHash" | "state" | "perception"> | undefined = reached(
      covered,
      owner.reached?.state?.packHash,
    ),
  ) => {
    const moved = await store.record(authorization, scope, line, cursor, through, carry, []);
    if (moved === "recorded") {
      const start =
        kept ??
        (live && {
          packHash: live.before.packContentHash!,
          state: ruleState(live.before.document.state),
        });
      if (start) reach({ ...start, carry, state: afterCommand(start.state) });
    }
    return { continue: moved === "recorded" && through < to };
  };
  if (commandId === undefined) return through === covered ? { continue: false } : passOver();
  const evaluable = answers || (handled && packRules.some(watchesThing));
  if (visiting && visitorChanges.length > 0 && (held !== undefined || !evaluable))
    return passOver();
  if (held !== undefined && commandId !== held.nextCommandId) {
    if (command.some((event) => KERNEL_EVENT_TYPES.has(event.type)))
      throw new Error("a held rule group must be resumed by its continuation");
    return passOver();
  }

  const cutoffPartitionSequence = head?.partitionSequence ?? held?.cutoffPartitionSequence;
  if (cutoffPartitionSequence === undefined) throw new Error("missing rule continuation cutoff");
  const ruleCutoff = held?.ruleCutoffPartitionSequence ?? cutoffPartitionSequence;
  const inherited =
    hasAuthoredRules && branch
      ? await store.authoredRulesAtCut(
          authorization,
          { ...scope, timelineId: branch.parentCut.timelineId },
          branch.parentCut.heads,
        )
      : [];
  const authored = live
    ? authoredAtCut(live.facts.authored ?? [])
    : hasAuthoredRules
      ? await store.authoredRulesBefore(authorization, scope, ruleCutoff)
      : [];
  const rules = effectiveRules(packRules, [...inherited, ...authored]);
  const watched = handled && rules.some(watchesThing);
  const packHash = installed?.contentHash ?? branch?.packHash;
  const policies =
    rules.some(answersPerception) && reached(covered, packHash)?.perception === undefined
      ? live
        ? live.pack
        : await installedOf("policies")
      : undefined;
  const perception = rules.some(answersPerception)
    ? (reached(covered, packHash)?.perception ?? (policies && installedPerceptionPolicy(policies)))
    : undefined;
  if (
    packHash === undefined ||
    rules.length === 0 ||
    (kernelEvents.length === 0 && held === undefined && perception === undefined && !watched)
  )
    return passOver();

  // The state at the cursor: where the owner's last pass left it, or else replayed.
  const state =
    reached(covered, packHash)?.state ??
    ruleState(
      live
        ? live.before.document.state
        : (branch
            ? await branch.replay(covered, packHash)
            : await replayToSequence(authorization, scope, covered, packHash, {
                events,
                snapshots: new PostgreSqlSnapshotStore(client),
                artifacts,
                birth: new PostgreSqlWorldProvisioningStore(client),
                decodeResource,
              })
          ).state,
    );
  const transition = ruleTransition(changes, state, rules, perception, held?.group);
  if (!transition) return passOver({ packHash, state, ...(perception && { perception }) });

  const { from, toTime, acted, evaluated, after } = transition;
  const cause = head?.ruleFiringId;
  const carried =
    carry.depth === undefined
      ? undefined
      : (plainValue(decodeCanonicalNode(carry.depth as never)) as CarriedRuleDepth);
  const atCarriedTime = carried?.at === from;
  const receipt: Awaited<ReturnType<typeof store.receipt>> = live
    ? { type: live.commandType, result: target.result, status: "committed" }
    : held === undefined
      ? await store.receipt(
          authorization,
          tenantId,
          commandId,
          atCarriedTime && cause === undefined,
        )
      : nextReceipt;
  const firingDepth =
    cause === undefined
      ? undefined
      : (live?.facts.depths?.[cause] ?? (await store.depth(authorization, tenantId, cause)));
  const depth = held?.depth ?? firingDepth ?? 0;
  const receiptValue = receipt?.result as { readonly complete?: boolean } | undefined;
  const holdEnd = receiptValue?.complete === false;
  const localControls = hostEnabled
    ? live
      ? (live.facts.controls ?? []).map((c) => ({ ruleId: c.ruleId ?? null, enabled: c.enabled }))
      : await store.controlsAt(
          authorization,
          scope,
          rules.map((rule) => rule.id),
          cutoffPartitionSequence,
        )
    : [];
  const changed = new Set(localControls.map((setting) => setting.ruleId));
  const controls = [
    ...(branch?.controls ?? []).filter((setting) => !changed.has(setting.ruleId)),
    ...localControls,
  ];
  const evaluatedIds = new Set(evaluated.map(({ id }) => id));
  const disabledRuleIds = controls.flatMap(({ ruleId, enabled }) =>
    enabled || ruleId === null || !evaluatedIds.has(ruleId) ? [] : [ruleId],
  );
  let suppression: RuleSuppression | undefined;
  if (!hostEnabled) suppression = { reason: "host-disabled" };
  else if (controls.some(({ ruleId, enabled }) => ruleId === null && !enabled))
    suppression = { reason: "disabled" };
  else if (disabledRuleIds.length > 0)
    suppression = { reason: "disabled", ruleIds: disabledRuleIds };

  const { firings, emitting, heldGroup, cooldowns, deepest } = evaluateRuleTransition(transition, {
    line,
    commandId,
    depth,
    carried,
    advance: receipt?.type === "world.advance",
    holdEnd,
    suppression,
    cooldowns:
      carry.cooldowns === undefined
        ? []
        : (plainValue(
            decodeCanonicalNode(carry.cooldowns as never),
          ) as readonly RuleCooldownEntry[]),
  });
  const nextCarry = {
    cooldowns: encodeCanonicalNode(cooldowns),
    // A visitor's act runs no work of the world's, so what a rule made due keeps its depth.
    ...(deepest === 0
      ? acted && carry.depth !== undefined
        ? { depth: carry.depth }
        : {}
      : {
          depth: encodeCanonicalNode({ at: toTime, depth: deepest }),
        }),
    ...(heldGroup === undefined
      ? {}
      : {
          held: encodeCanonicalNode({
            group: heldGroup,
            nextCommandId: nextContinuationCommandId(commandId),
            depth,
            cutoffPartitionSequence,
            ruleCutoffPartitionSequence: ruleCutoff,
          }),
        }),
  };
  const recorded = await store.record(
    authorization,
    scope,
    line,
    cursor,
    through,
    nextCarry,
    firings,
  );
  if (recorded === "moved") return { continue: false };
  reach({ carry: nextCarry, packHash, state: after, ...(perception && { perception }) });
  for (const firing of emitting) {
    const over = await run(firing);
    if (over) return over;
  }
  return { continue: through < to || heldGroup !== undefined };
}
