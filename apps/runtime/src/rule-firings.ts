import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  JOURNAL_EVENT_REGISTRY,
  type JournalExecuteResult,
  JournalRangeReader,
  JournalRouteNotFoundError,
  plainValue,
  type RuleFiringCommand,
  replayToSequence,
  ruleCommandId,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldCommandResult,
} from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, decodeRuleFiringId } from "@clockgrove/contracts";
import { replayWorldEvents, type WorldEvent, type WorldState } from "@clockgrove/domain";
import {
  evaluateRules,
  ruleCommandPayload,
  ruleFiringId,
  worldRegistryIdentity,
} from "@clockgrove/kernel";
import {
  type PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlRuleFiringStore,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
  type RuleFiringDraft,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

import type { RuntimeScope } from "./types.js";

/** Events read per page while gathering the next command's transition (partition replay's page). */
const RULE_PASS_PAGE = 2_000n;
/** Pending firings a pass resumes before it evaluates the next transition. */
const RULE_PASS_PENDING = 64;
/** `evaluateRules` calls one transition may take, each at most `RULE_MAX_FIRINGS` firings. */
const RULE_PASS_CALLS = 64;
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);
/** The trace outcomes recorded as suppressed firings, with their reasons (as the scenario engine). */
const SUPPRESSED: ReadonlyMap<string, string> = new Map([
  ["depth-exceeded", "depth"],
  ["fanout-exceeded", "fanout"],
  ["cooldown", "cooldown"],
]);

/** What the post-commit pass needs of its owner: submitting a rule command, and test seams. */
export interface RulePassOwner {
  /** Submits a firing's command through the ordinary command path; a retry finds its receipt. */
  submit(scope: RuntimeScope, firing: RuleFiringCommand): Promise<WorldCommandResult>;
  /** Runs after a firing's command is decided and before the firing is settled. */
  beforeSettle?(): Promise<void>;
}

interface DeclaredRule {
  readonly id: string;
  readonly version: number;
  readonly trigger: { readonly kind: string };
  readonly intents: readonly { readonly commandType: string; readonly commandVersion: number }[];
}

/**
 * The post-commit rule pass (issue 526), run as the world's system principal outside the command's
 * transaction, after `recordCommittedPerceptions`'s pattern. It first resumes the partition's pending
 * firings: each resubmits its command under the request ID its firing ID derives, which finds the
 * first attempt's receipt, and is settled from it. It then evaluates the pack's rules over the next
 * committed command after its cursor, one command per pass: it records every firing (emitting, or
 * suppressed by depth, fanout or cooldown) and moves the cursor in one transaction, then submits each
 * emitting firing's command in order and settles the firing. A pass that fails leaves the cursor or the
 * pending firings for the next pass. It resolves `continue: true` while the cursor trails the
 * delivered command's events after a pass that moved it.
 */
export async function recordCommittedRuleFirings(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  result: JournalExecuteResult,
  owner: RulePassOwner,
): Promise<{ readonly continue: boolean }> {
  const first = result.events[0];
  const last = result.events.at(-1);
  if (result.outcome === "rejected" || first === undefined || last === undefined)
    return { continue: false };
  const { tenantId, worldId, timelineId, partitionId } = first;
  const scope = { tenantId, worldId, timelineId, partitionId };
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const store = new PostgreSqlRuleFiringStore(client);

  let space: RuntimeScope | undefined;
  const run = async (firing: RuleFiringCommand) => {
    if (space === undefined) {
      const spaceId = await store.spaceOf(authorization, scope);
      if (spaceId === undefined) throw new Error("the rule pass's partition has no space");
      space = { tenantId, worldId, timelineId, spaceId: decodeOpaqueId(spaceId, "SpaceId") };
    }
    const decided = await owner.submit(space, firing);
    await settle(firing.firingId, decided.outcome === "rejected", decided.value);
  };
  const settle = async (firingId: string, rejected: boolean, value: unknown) => {
    await owner.beforeSettle?.();
    const stored = value as {
      readonly refusal?: { readonly code?: unknown };
      readonly reasonCode?: unknown;
    } | null;
    const reason = String(stored?.refusal?.code ?? stored?.reasonCode ?? "refused");
    await store.settle(
      authorization,
      tenantId,
      firingId,
      rejected ? "refused" : "committed",
      rejected ? reason : null,
    );
  };
  // A pending firing's command may have been decided before its pass stopped: its receipt, found by
  // the request ID the firing ID derives, settles it without a second submission.
  for (const pending of await store.pending(authorization, scope, RULE_PASS_PENDING)) {
    const receipt = await store.receipt(authorization, tenantId, pending.commandId);
    if (receipt !== undefined) {
      await settle(pending.firingId, receipt.status === "rejected", receipt.result);
      continue;
    }
    const intent = pending.intent as { commandType: string; command: unknown };
    await run({
      firingId: decodeRuleFiringId(pending.firingId),
      triggerCommandId: decodeOpaqueId(pending.triggerCommandId, "CommandId"),
      commandType: intent.commandType,
      payload: plainValue(decodeCanonicalNode(intent.command as never)) as Record<string, unknown>,
    });
  }

  const cursor = await store.cursor(authorization, scope);
  const covered = cursor?.coveredSequence ?? 0n;
  const to = last.partitionSequence;
  if (covered >= to) return { continue: false };

  // The next command's events: the run of events after the cursor that share its command ID.
  const events = new JournalRangeReader(
    new PostgreSqlJournalRangeSource(client, authorization),
    JOURNAL_EVENT_REGISTRY,
  );
  const partition = { tenantId, timelineId, partitionId };
  const command: Awaited<ReturnType<JournalRangeReader["readPartition"]>> = [];
  for (let from = covered + 1n; from <= to; from += RULE_PASS_PAGE) {
    const end = from + RULE_PASS_PAGE - 1n < to ? from + RULE_PASS_PAGE - 1n : to;
    const page = await events.readPartition(partition, { from, to: end });
    const commandId = command[0]?.commandId ?? page[0]?.commandId;
    const run = page.findIndex((event) => event.commandId !== commandId);
    command.push(...(run === -1 ? page : page.slice(0, run)));
    if (run !== -1 || page.length === 0) break;
  }
  const head = command[0];
  const through = command.at(-1)?.partitionSequence;
  if (head === undefined || through === undefined) return { continue: false };
  const carry = cursor?.carry ?? {};

  // The installed pack's rules (its content hash is the replay's); a pack without rules has no rows.
  const installed = await new PostgreSqlWorldOwnerReader(client)
    .installedResources(authorization, { tenantId, worldId, timelineId } as never, "rules")
    .catch((error: unknown) => {
      if (error instanceof JournalRouteNotFoundError) return undefined;
      throw error;
    });
  const rules = (installed?.resources ?? []).map((resource) =>
    decodeResource(resource.content, resource.path),
  ) as DeclaredRule[];
  const kernelEvents = command
    .filter((event) => KERNEL_EVENT_TYPES.has(event.type))
    .map(
      (event) =>
        plainValue(
          decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
        ) as WorldEvent,
    );
  if (installed === undefined || rules.length === 0 || kernelEvents.length === 0) {
    const moved = await store.record(authorization, scope, covered, through, carry, []);
    return { continue: moved === "recorded" && through < to };
  }

  const before = await replayToSequence(authorization, scope, covered, installed.contentHash, {
    events,
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts,
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
  });
  const after: WorldState = replayWorldEvents(before.state, kernelEvents as never);
  // A rule command's transition runs at its firing's depth; any other command's at 0.
  const cause = head.ruleFiringId;
  const level =
    cause === undefined ? 0 : ((await store.depth(authorization, tenantId, cause)) ?? 0);
  const catalog = worldRegistryIdentity().commands.map(([type, version]) => ({ type, version }));
  const declared = new Map(rules.map((rule) => [`${rule.id}@${rule.version}`, rule]));
  let cooldowns: unknown =
    carry.cooldowns === undefined ? [] : plainValue(decodeCanonicalNode(carry.cooldowns as never));
  let continuation: unknown;
  const firings: RuleFiringDraft[] = [];
  const emitting: RuleFiringCommand[] = [];
  for (let call = 0; ; call += 1) {
    if (call === RULE_PASS_CALLS) throw new Error("rule evaluation did not converge");
    const outcome = evaluateRules({
      rules,
      catalog,
      transition: {
        from: before.state.simulationTime,
        to: after.simulationTime,
        before: before.state,
        after,
        events: kernelEvents,
      },
      cooldowns: cooldowns as never,
      depth: level,
      ...(continuation === undefined ? {} : { continuation }),
    });
    // The pack's rules were validated at install; a refusal here is a defect, so the pass fails.
    if (!outcome.ok)
      throw new Error(`rule evaluation refused at ${outcome.error.path}: ${outcome.error.code}`);
    const evaluated = outcome.result;
    let next = 0;
    for (const entry of evaluated.trace) {
      const rule = declared.get(`${entry.ruleId}@${entry.ruleVersion}`);
      if (rule === undefined) throw new Error("a trace entry names no installed rule");
      const emitted = entry.outcome === "emitted";
      const reason = SUPPRESSED.get(entry.outcome);
      if (!emitted && reason === undefined) continue;
      rule.intents.forEach((intentDeclared, index) => {
        const intent = emitted ? evaluated.intents[next++] : undefined;
        if (emitted && intent === undefined) throw new Error("an emitting firing lost an intent");
        const intentKey = intent?.intentKey ?? `${entry.firingKey}/${index}`;
        const firingId = decodeRuleFiringId(
          ruleFiringId({
            worldId,
            timelineId,
            ruleId: entry.ruleId,
            ruleVersion: entry.ruleVersion,
            triggerKey: entry.triggerKey,
            intentKey,
          }),
        );
        const payload = intent === undefined ? undefined : ruleCommandPayload(intent);
        firings.push({
          firingId,
          ruleId: entry.ruleId,
          ruleVersion: entry.ruleVersion,
          triggerCommandId: head.commandId,
          simulationTime: entry.firedAt,
          depth: level + 1,
          trigger: { kind: rule.trigger.kind, key: entry.triggerKey, firedAt: `${entry.firedAt}` },
          evidence: {
            firingKey: entry.firingKey,
            outcome: entry.outcome,
            eventIds: rule.trigger.kind === "event" ? [entry.triggerKey] : [],
          },
          intent: {
            intentKey,
            commandType: intentDeclared.commandType,
            commandVersion: intentDeclared.commandVersion,
            ...(payload === undefined ? {} : { command: encodeCanonicalNode(payload) }),
          },
          commandId: payload === undefined ? null : ruleCommandId(firingId),
          disposition: payload === undefined ? "suppressed" : "pending",
          reason: reason ?? null,
        });
        if (payload !== undefined)
          emitting.push({
            firingId,
            triggerCommandId: head.commandId as CommandId,
            commandType: intentDeclared.commandType,
            payload,
          });
      });
    }
    cooldowns = evaluated.cooldowns;
    if (evaluated.complete) break;
    continuation = evaluated.continuation;
  }
  const recorded = await store.record(
    authorization,
    scope,
    covered,
    through,
    { cooldowns: encodeCanonicalNode(cooldowns) },
    firings,
  );
  if (recorded === "moved") return { continue: false };
  for (const firing of emitting) await run(firing);
  return { continue: through < to };
}
