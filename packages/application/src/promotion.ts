import {
  type ChangesetRefusal,
  type ChangesetRefusalCode,
  type ChangesetTarget,
  decodeOpaqueId,
  type PackUpgradeEvidence,
  type PromotionAnswer,
  type PromotionConfirmation,
  type PromotionReferenceQuestion,
} from "@clockgrove/contracts";
import {
  type AuthoringDefinitions,
  applyAuthoredSpace,
  authoredEntity,
  type ChangesetValidationInput,
  compileWorldChangeset,
  componentInstances,
  decodeAuthoredSpace,
  isBuiltInKind,
  type NormalizedOperation,
  type PreviewSeedStock,
  type RuleDefinition,
  storedPreviewChangeset,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "./authority-decision.js";
import type { compileAtFork } from "./branch-changesets.js";

type ForkPlan = Extract<ReturnType<typeof compileAtFork>, { commands: unknown }>;

/** Stable identity for the exact scoped evidence displayed in a promotion question. */
export function promotionConflictId(value: unknown) {
  return sha256Hex(canonicalBytes(value));
}

/** A retained catalog may normalize identity only; current validation still owns executability. */
export function retainedPromotionSource(
  value: unknown,
  canonical: string,
  id: string,
  hash: string,
  input: ChangesetValidationInput,
) {
  const source = storedPreviewChangeset(new TextEncoder().encode(canonical), id, hash);
  if (!source) return;
  const pack = { ...input.pack };
  const commands = [...input.commands];
  const add = (
    key: "archetypes" | "componentTypes" | "relationshipKinds" | "assets" | "policies",
    value: string,
  ) => {
    pack[key] = [...new Set([...pack[key], value])];
  };
  for (const op of source.operations) {
    if (!("target" in op) || op.action === "remove") continue;
    if (op.target === "entity") add("archetypes", op.archetypeId);
    if (op.target === "component")
      add("componentTypes", `${op.componentType}@${op.componentVersion}`);
    if (op.target === "relationship") add("relationshipKinds", op.kind);
    if (op.target === "asset-binding") add("assets", op.assetId);
    if (op.target === "policy-reference") add("policies", op.policyRef);
    const intents = op.target === "rule" ? op.rule.intents : op.target === "schedule" ? [op] : [];
    for (const intent of intents)
      if (
        !commands.some((c) => c.type === intent.commandType && c.version === intent.commandVersion)
      )
        commands.push({ type: intent.commandType, version: intent.commandVersion });
  }
  const normalized = compileWorldChangeset(value, { ...input, pack, commands });
  return "changesetHash" in normalized && normalized.changesetHash === hash ? source : undefined;
}

type ReferenceCheck =
  | (Pick<PromotionReferenceQuestion, "kind" | "reference" | "before" | "current"> &
      Partial<Pick<PromotionReferenceQuestion, "choices">>)
  | { readonly resolved: string };

type CreatedReferences = ReadonlyMap<ChangesetTarget, ReadonlySet<string>>;

function inspectNewSpace(
  op: Extract<NormalizedOperation, { action: "create"; target: "space" }>,
  fork: WorldState,
  live: WorldState,
  createdRegions: ReadonlySet<string>,
): ReferenceCheck[] {
  const checks: ReferenceCheck[] = [];
  const pinned = (reference: string, before: unknown, current: unknown, moved = false) => {
    if (before === null || current === null)
      checks.push({ kind: "deleted_reference", reference, before, current });
    else if (promotionConflictId(before) !== promotionConflictId(current))
      checks.push({
        kind: moved ? "moved_reference" : "modified_reference",
        reference,
        before,
        current,
      });
    else checks.push({ resolved: reference });
  };
  const frame = (world: WorldState) =>
    world.spatialFrames.find(
      (f) => f.frameId === op.region.frameId && f.version === op.region.frameVersion,
    ) ?? null;
  pinned(op.region.frameId, frame(fork), frame(live));
  const regions = (world: WorldState, id: string) =>
    world.spatialRegions?.find((r) => r.regionId === id) ?? null;
  const parent = op.region.parent;
  if (parent && createdRegions.has(parent.regionId)) checks.push({ resolved: parent.regionId });
  else if (parent) {
    const before = regions(fork, parent.regionId);
    const current = regions(live, parent.regionId);
    const moved =
      before !== null &&
      current !== null &&
      (before.frameId !== current.frameId ||
        before.frameVersion !== current.frameVersion ||
        promotionConflictId(before.parent ?? null) !== promotionConflictId(current.parent ?? null));
    pinned(parent.regionId, before, current, moved);
  }
  const current = regions(live, op.id);
  if (current || live.entities.some((e) => e.spaceId === op.id))
    checks.push({
      kind: "occupancy",
      reference: op.id,
      before: null,
      current: current ?? { spaceId: op.id },
      choices: ["cancel_promotion"],
    });
  return checks;
}

function inspectResourceSeed(
  op: Extract<NormalizedOperation, { action: "seed"; kind: "resource" }>,
  fork: WorldState,
  live: WorldState,
  stock: PreviewSeedStock | undefined,
  quantities: Map<string, number>,
  createdTarget?: WorldEntity,
): ReferenceCheck[] {
  if (!("id" in op.entityId)) return [];
  const targetId = op.entityId.id;
  const active = (world: WorldState, id: string) =>
    world.entities.find(
      (entity) =>
        entity.objectId === id && (!entity.lifecycle || entity.lifecycle.status === "active"),
    );
  const target = createdTarget ?? active(fork, targetId);
  const kind = target?.resource?.kind;
  const donorId = kind && isBuiltInKind(kind) ? stock?.[kind] : undefined;
  const donor = donorId ? active(live, donorId) : undefined;
  const available = donorId ? (quantities.get(donorId) ?? donor?.resource?.quantity ?? 0) : 0;
  const checks: ReferenceCheck[] = [];
  if (!donorId)
    checks.push({
      kind: "rule_policy_incompatibility",
      reference: "policy.previewSeedStock",
      before: kind ?? null,
      current: stock ?? null,
      choices: ["cancel_promotion"],
    });
  if (createdTarget) checks.push({ resolved: targetId });
  const result = checks.concat(
    [...(createdTarget ? [] : [targetId]), ...(donorId ? [donorId] : [])].map(
      (reference): ReferenceCheck => {
        const before = active(fork, reference) ?? null;
        const current = active(live, reference) ?? null;
        if (!before || !current) return { kind: "deleted_reference", reference, before, current };
        if (
          !current.resource ||
          current.resource.kind !== kind ||
          (reference === donorId && available < Number(op.quantity))
        )
          return {
            kind:
              reference === donorId && current.resource && available < Number(op.quantity)
                ? "budget"
                : "modified_reference",
            reference,
            before,
            current:
              reference === donorId && available !== current.resource?.quantity
                ? { ...current, availableQuantity: available }
                : current,
            choices: ["cancel_promotion"],
          };
        if (promotionConflictId(before) === promotionConflictId(current))
          return { resolved: reference };
        const moved =
          before.spaceId !== current.spaceId ||
          (before.locationId ?? null) !== (current.locationId ?? null) ||
          promotionConflictId(before.containment ?? null) !==
            promotionConflictId(current.containment ?? null) ||
          promotionConflictId(before.pose) !== promotionConflictId(current.pose);
        return {
          kind: moved ? "moved_reference" : "modified_reference",
          reference,
          before,
          current,
        };
      },
    ),
  );
  if (
    donorId &&
    result.every(
      (check) =>
        "resolved" in check ||
        (check.kind !== "deleted_reference" && !check.choices?.includes("cancel_promotion")),
    )
  ) {
    const quantity = Number(op.quantity);
    quantities.set(donorId, available - quantity);
    const currentTarget = createdTarget ?? active(live, targetId);
    quantities.set(
      targetId,
      (quantities.get(targetId) ?? currentTarget?.resource?.quantity ?? 0) + quantity,
    );
  }
  return result;
}

/** Unchanged physical identity may be reused; semantic differences require creator answers. */
function inspectPhysicalOperation(
  op: NormalizedOperation,
  fork: WorldState,
  live: WorldState,
  created: CreatedReferences,
): ReferenceCheck[] {
  const checks: ReferenceCheck[] = [];
  const lookup = (world: WorldState, target: string, id: string): unknown => {
    if (target === "space")
      return (
        world.spatialRegions?.find((r) => r.regionId === id) ??
        (world.entities.some((e) => e.spaceId === id) ? { spaceId: id } : null)
      );
    if (target === "relationship")
      return world.structuralRelationships?.find((r) => r.id === id) ?? null;
    if (target === "component")
      return (
        world.entities.find(
          (e) =>
            (!e.lifecycle || e.lifecycle.status === "active") &&
            componentInstances(e).some((c) => c.id === id),
        ) ?? null
      );
    return (
      world.entities.find(
        (e) =>
          e.objectId === id &&
          (!e.lifecycle || e.lifecycle.status === "active") &&
          (target !== "portal" || e.portal !== undefined),
      ) ?? null
    );
  };
  const inspect = (target: ChangesetTarget, reference: string, creating = false) => {
    if (!creating && created.get(target)?.has(reference)) {
      checks.push({ resolved: reference });
      return;
    }
    const before = lookup(fork, target, reference),
      current = lookup(live, target, reference);
    if (creating) {
      if (current !== null)
        checks.push({
          kind: "occupancy",
          reference,
          before,
          current,
          choices: ["cancel_promotion"],
        });
    } else if (before === null || current === null)
      checks.push({ kind: "deleted_reference", reference, before, current });
    else if (promotionConflictId(before) === promotionConflictId(current))
      checks.push({ resolved: reference });
    else {
      const owner = (world: WorldState) =>
        world.entities.find((e) =>
          target === "component"
            ? componentInstances(e).some((c) => c.id === reference)
            : e.objectId === reference,
        );
      const a = owner(fork),
        b = owner(live);
      const regionBefore = fork.spatialRegions?.find((r) => r.regionId === reference),
        regionCurrent = live.spatialRegions?.find((r) => r.regionId === reference);
      const regionMoved =
        target === "space" &&
        regionBefore &&
        regionCurrent &&
        promotionConflictId([
          regionBefore.frameId,
          regionBefore.frameVersion,
          regionBefore.parent ?? null,
        ]) !==
          promotionConflictId([
            regionCurrent.frameId,
            regionCurrent.frameVersion,
            regionCurrent.parent ?? null,
          ]);
      const moved =
        a &&
        b &&
        promotionConflictId([a.spaceId, a.locationId ?? null, a.pose, a.containment ?? null]) !==
          promotionConflictId([b.spaceId, b.locationId ?? null, b.pose, b.containment ?? null]);
      checks.push({
        kind: moved || regionMoved ? "moved_reference" : "modified_reference",
        reference,
        before,
        current,
      });
    }
  };
  const ref = (
    target: ChangesetTarget,
    value: { readonly id: string } | { readonly symbol: string } | null,
  ) => {
    if (value && "id" in value) inspect(target, value.id);
  };
  if (op.action === "move") {
    ref("entity", op.entityId);
    ref("space", op.toSpaceId);
    ref("entity", op.toLocationId);
    if ("id" in op.entityId) {
      const rootId = op.entityId.id;
      const destinationId = op.toLocationId && "id" in op.toLocationId ? op.toLocationId.id : null;
      const affected = (world: WorldState) => {
        const locations = new Set([rootId]);
        const carried = new Set<string>();
        if (op.occupancy === "carry") {
          // Follow the same transitive occupant closure as applyAuthoredMove.
          let changed = true;
          while (changed) {
            changed = false;
            for (const entity of world.entities)
              if (
                entity.locationId &&
                locations.has(entity.locationId) &&
                !locations.has(entity.objectId)
              ) {
                locations.add(entity.objectId);
                changed = true;
              }
          }
        }
        for (const entity of world.entities)
          if (
            entity.objectId !== rootId &&
            entity.locationId &&
            (locations.has(entity.locationId) || entity.locationId === destinationId)
          )
            carried.add(entity.objectId);
        return [...carried].sort();
      };
      const before = affected(fork),
        current = affected(live);
      if (promotionConflictId(before) !== promotionConflictId(current))
        checks.push({ kind: "occupancy", reference: rootId, before, current });
    }
    return checks;
  }
  if (!("target" in op)) return checks;
  if (op.action === "create") inspect(op.target, op.id, true);
  else ref(op.target, op.id);
  if (op.action === "remove") return checks;
  switch (op.target) {
    case "entity":
      ref("space", op.spaceId);
      ref("entity", op.locationId);
      break;
    case "component":
      ref("entity", op.entityId);
      break;
    case "relationship":
      ref("entity", op.fromId);
      ref("entity", op.toId);
      break;
    case "portal":
      ref("space", op.fromSpaceId);
      ref("space", op.toSpaceId);
      break;
    case "space": {
      const frame = (world: WorldState) =>
        world.spatialFrames.find(
          (f) => f.frameId === op.region.frameId && f.version === op.region.frameVersion,
        ) ?? null;
      const before = frame(fork),
        current = frame(live);
      if (!before || !current)
        checks.push({ kind: "deleted_reference", reference: op.region.frameId, before, current });
      else if (promotionConflictId(before) !== promotionConflictId(current))
        checks.push({ kind: "modified_reference", reference: op.region.frameId, before, current });
      else checks.push({ resolved: op.region.frameId });
      if (op.region.parent) inspect("space", op.region.parent.regionId);
      break;
    }
  }
  return checks;
}

/** Effective journal declarations overlay the installed definitions at each live cut. */
export interface PromotionDefinitions {
  readonly fork: readonly RuleDefinition[];
  readonly current: readonly RuleDefinition[];
}

function inspectDefinitionOperation(
  op: NormalizedOperation,
  fork: WorldState,
  live: WorldState,
  definitions: PromotionDefinitions,
  catalog: ChangesetValidationInput["pack"],
  created: CreatedReferences,
): ReferenceCheck[] {
  if (
    !("target" in op) ||
    !["rule", "schedule", "policy-reference", "asset-binding"].includes(op.target)
  )
    return [];
  const checks: ReferenceCheck[] = [];
  const inspect = (reference: string, before: unknown, current: unknown, creating = false) => {
    if (creating) {
      if (current !== null)
        checks.push({
          kind: "occupancy",
          reference,
          before,
          current,
          choices: ["cancel_promotion"],
        });
    } else if (before === null || current === null)
      checks.push({ kind: "deleted_reference", reference, before, current });
    else if (promotionConflictId(before) === promotionConflictId(current))
      checks.push({ resolved: reference });
    else checks.push({ kind: "modified_reference", reference, before, current });
  };
  const id = typeof op.id === "string" ? op.id : "id" in op.id ? op.id.id : null;
  if (id !== null && op.action !== "create" && created.get(op.target)?.has(id))
    checks.push({ resolved: id });
  else if (id !== null) {
    const lookup = (world: WorldState, rules: readonly RuleDefinition[]) => {
      if (op.target === "rule" || op.target === "schedule")
        return rules.find((rule) => rule.id === id) ?? null;
      if (op.target === "asset-binding")
        return world.assetBindings?.find((binding) => binding.bindingId === id) ?? null;
      if (id !== "lifecycle.successor") return null;
      return world.successorPolicy === undefined
        ? catalog.policySlots.includes(id)
          ? { policySlot: id, source: "installed" }
          : null
        : world.successorPolicy;
    };
    inspect(
      id,
      lookup(fork, definitions.fork),
      lookup(live, definitions.current),
      op.action === "create",
    );
  }
  const physical = (target: "entity" | "space", reference: string) => {
    checks.push(
      ...inspectPhysicalOperation(
        { opId: op.opId, action: "remove", target, id: { id: reference } },
        fork,
        live,
        created,
      ),
    );
  };
  if (op.action === "remove") return checks;
  if (op.target === "asset-binding") {
    if ("id" in op.subjectId) physical("entity", op.subjectId.id);
    if (catalog.assets.includes(op.assetId)) checks.push({ resolved: op.assetId });
  }
  if (op.target === "policy-reference" && catalog.policies.includes(op.policyRef))
    checks.push({ resolved: op.policyRef });
  if (op.target === "rule") {
    const trigger = op.rule.trigger;
    if (trigger.kind === "geofence") physical("space", trigger.regionId);
    if ((trigger.kind === "geofence" || trigger.kind === "threshold") && trigger.objectId !== null)
      physical("entity", trigger.objectId);
    if (trigger.kind === "perception") {
      physical("entity", trigger.characterId);
      if (trigger.aboutId !== null) physical("entity", trigger.aboutId);
    }
  }
  return checks;
}

/** Classify validator incompatibilities without allowing an answer to waive validation. */
export function promotionRefusalKind(
  code: ChangesetRefusalCode,
): PromotionReferenceQuestion["kind"] {
  switch (code) {
    case "grant_missing":
    case "grant_unknown":
    case "grant_unneeded":
      return "permission";
    case "unknown_asset":
      return "asset_version";
    case "unknown_component_type":
    case "invalid_type":
    case "unknown_field":
    case "missing_field":
      return "schema_migration";
    case "unknown_policy":
    case "invalid_rule":
    case "rule_cycle":
    case "unknown_command":
    case "forbidden_content":
    case "credential":
    case "prompt_rule":
      return "rule_policy_incompatibility";
    case "occupancy_required":
    case "already_exists":
    case "still_referenced":
    case "duplicate_id":
      return "occupancy";
    case "too_large":
    case "too_many_operations":
    case "out_of_range":
      return "budget";
    case "unknown_archetype":
    case "unknown_relationship_kind":
      return "pack_change";
    case "unknown_reference":
    case "removed_reference":
      return "deleted_reference";
    case "unknown_symbol":
      return "deleted_reference";
    case "placement_by_update":
      return "moved_reference";
    case "invalid_region":
    case "base_mismatch":
    case "question_free_text":
    case "question_unknown_option":
      return "modified_reference";
    default: {
      const unreachable: never = code;
      throw new TypeError(`unclassified changeset refusal: ${unreachable}`);
    }
  }
}

/** Validator paths address the original operation order, before command dependency sorting. */
function refusalOperationId(refusal: ChangesetRefusal, original: ForkPlan): string {
  const index = /^changeset\.operations\[(\d+)\](?:\.|$)/u.exec(refusal.path)?.[1];
  return (
    (index === undefined ? undefined : original.changeset.operations[Number(index)])?.opId ??
    original.changeset.operations[0]?.opId ??
    "changeset"
  );
}

/** Pure, effect-free preparation. Both physical states are read by the authorized persistence adapter. */
export function preparePhysicalPromotion(
  promotionId: string,
  principalId: string,
  original: ForkPlan,
  fork: WorldState,
  live: ChangesetValidationInput,
  answers: readonly PromotionAnswer[],
  confirmation?: PromotionConfirmation,
  stock?: PreviewSeedStock,
  definitions: PromotionDefinitions = { fork: [], current: [] },
  authoringDefinitions?: AuthoringDefinitions,
  commandPermission = true,
  packUpgrade?: PackUpgradeEvidence,
) {
  if (
    live.world.tenantId !== fork.tenantId ||
    live.world.worldId !== fork.worldId ||
    live.world.timelineId !== fork.timelineId ||
    live.world.partitionId !== fork.partitionId ||
    original.changeset.base.timelineId !== fork.timelineId ||
    original.changeset.base.heads.find(
      (head) => head.partitionId === (live.routedPartitionId ?? fork.partitionId),
    )?.revision !== fork.revision ||
    live.heads.find((head) => head.partitionId === (live.routedPartitionId ?? fork.partitionId))
      ?.revision !== live.world.revision ||
    original.branchTimelineId === fork.timelineId
  )
    throw new TypeError("promotion requires the original parent and its current live partition");
  const address = {
    promotionId: decodeOpaqueId(promotionId, "PromotionId"),
    principalId,
    tenantId: fork.tenantId,
    worldId: fork.worldId,
    branchTimelineId: original.branchTimelineId,
    liveTimelineId: fork.timelineId,
    partitionId: live.routedPartitionId ?? live.world.partitionId,
    originalHash: original.changesetHash,
  };
  const base = { timelineId: live.world.timelineId, heads: live.heads };
  const questions: PromotionReferenceQuestion[] = [];
  const resolved: Array<{ opId: string; reference: string }> = [];
  const block = (
    kind: PromotionReferenceQuestion["kind"],
    reference: string,
    before: unknown,
    current: unknown,
  ) => {
    if (promotionConflictId(before) === promotionConflictId(current)) return;
    const difference = { kind, reference, before, current };
    questions.push({
      ...difference,
      opId: original.changeset.operations[0]?.opId ?? "changeset",
      choices: ["cancel_promotion"],
      questionId: promotionConflictId([address, base, difference]),
    });
  };
  if (!commandPermission) block("permission", "runtime:world-command", true, false);
  block("schema_migration", "world.schemaVersion", fork.schemaVersion, live.world.schemaVersion);
  if (
    !original.changeset.operations.some((op) => "target" in op && op.target === "policy-reference")
  )
    block(
      "rule_policy_incompatibility",
      "world.successorPolicy",
      fork.successorPolicy === undefined ? { source: "installed" } : fork.successorPolicy,
      live.world.successorPolicy === undefined
        ? { source: "installed" }
        : live.world.successorPolicy,
    );
  block("asset_version", "pack.assets", original.catalog.pack.assets, live.pack.assets);
  block(
    "schema_migration",
    "pack.componentTypes",
    original.catalog.pack.componentTypes,
    live.pack.componentTypes,
  );
  block(
    "rule_policy_incompatibility",
    "pack.policies",
    original.catalog.pack.policies,
    live.pack.policies,
  );
  block("rule_policy_incompatibility", "pack.commands", original.catalog.commands, live.commands);
  // Only earlier commands establish identities; live create collisions remain questions.
  const created = new Map<ChangesetTarget, Set<string>>();
  const quantities = new Map<string, number>();
  const createdEntityIds = new Set(
    original.commands.flatMap(({ payload }) =>
      payload.action === "create" && payload.target === "entity" ? [payload.id] : [],
    ),
  );
  const needsCreatedResources = original.commands.some(
    ({ payload }) =>
      payload.action === "seed" &&
      payload.kind === "resource" &&
      "id" in payload.entityId &&
      createdEntityIds.has(payload.entityId.id),
  );
  // Reconstruct only intended definitions at the fork, never branch suffix or live state.
  let intendedDefinitions = needsCreatedResources && authoringDefinitions ? fork : undefined;
  for (const { payload: op } of original.commands) {
    let checks: ReferenceCheck[];
    if (op.action === "seed" && op.kind === "environment") {
      const before = fork.weather.rainIntensity;
      const current = live.world.weather.rainIntensity;
      checks =
        before === current
          ? []
          : [{ kind: "modified_reference", reference: op.field, before, current }];
    } else if (op.action === "seed" && op.kind === "resource") {
      const targetId = "id" in op.entityId ? op.entityId.id : undefined;
      const createdTarget =
        targetId && created.get("entity")?.has(targetId)
          ? intendedDefinitions?.entities.find((entity) => entity.objectId === targetId)
          : undefined;
      checks = inspectResourceSeed(op, fork, live.world, stock, quantities, createdTarget);
    } else if (op.action === "create" && op.target === "space") {
      checks = inspectNewSpace(op, fork, live.world, created.get("space") ?? new Set());
    } else if (
      op.action === "move" ||
      ("target" in op &&
        ["entity", "component", "relationship", "portal", "space"].includes(op.target))
    ) {
      checks = inspectPhysicalOperation(op, fork, live.world, created);
    } else if (
      "target" in op &&
      ["rule", "schedule", "policy-reference", "asset-binding"].includes(op.target)
    ) {
      checks = inspectDefinitionOperation(op, fork, live.world, definitions, live.pack, created);
    } else {
      return { status: "unsupported_operation" as const, opId: op.opId };
    }
    if (op.action === "create") {
      if (intendedDefinitions && authoringDefinitions) {
        if (op.target === "space")
          intendedDefinitions = {
            ...intendedDefinitions,
            spatialRegions: applyAuthoredSpace(
              intendedDefinitions,
              decodeAuthoredSpace("create", op),
            ),
          };
        if (op.target === "entity")
          intendedDefinitions = {
            ...intendedDefinitions,
            entities: [
              ...intendedDefinitions.entities,
              authoredEntity(intendedDefinitions, op, authoringDefinitions),
            ],
          };
      }
      const identities = created.get(op.target) ?? new Set<string>();
      identities.add(op.id);
      created.set(op.target, identities);
    }
    for (const difference of checks) {
      if ("resolved" in difference)
        resolved.push({ opId: op.opId, reference: difference.resolved });
      else
        questions.push({
          ...difference,
          opId: op.opId,
          choices:
            difference.choices ??
            (difference.kind === "deleted_reference" || difference.before === null
              ? ["cancel_promotion"]
              : ["apply_proposed", "cancel_promotion"]),
          questionId: promotionConflictId([address, base, op.opId, difference]),
        });
    }
  }
  const result = compileWorldChangeset(
    { ...original.changeset, changesetId: `promotion-${promotionConflictId(address)}`, base },
    live,
  );
  if (!("commands" in result)) {
    if (result.status !== "refused") return result;
    const blocked = result.refusals.map(
      (refusal): PromotionReferenceQuestion => ({
        kind: promotionRefusalKind(refusal.code),
        reference: refusal.path,
        before: null,
        current: refusal,
        opId: refusalOperationId(refusal, original),
        choices: ["cancel_promotion"],
        questionId: promotionConflictId([address, base, refusal]),
      }),
    );
    questions.push(...blocked);
  }
  if (answers.length > questions.length) return { status: "answer_mismatch" as const, questions };
  const answered = new Set(answers.map((answer) => answer.questionId));
  if (
    answers.length !== answered.size ||
    answers.some(
      (answer) =>
        !questions.some(
          (q) => q.questionId === answer.questionId && q.choices.includes(answer.choice),
        ),
    )
  )
    return { status: "answer_mismatch" as const, questions };
  if (answers.some((answer) => answer.choice === "cancel_promotion"))
    return { status: "cancelled" as const, questions };
  if (questions.some((q) => !answered.has(q.questionId)))
    return { status: "needs_answers" as const, questions, resolved };
  if (!("commands" in result)) return result;
  const commands = result.commands.map((c) => ({
    ...c,
    commandId: decodeOpaqueId(
      `${TRUSTED_ID_PREFIX}promotion:${promotionConflictId([address, result.changesetHash, c.payload.opId])}`,
      "CommandId",
    ),
  }));
  const confirmationBytes = canonicalBytes([
    address,
    base,
    result.changesetHash,
    questions,
    commands,
    ...(packUpgrade ? [packUpgrade] : []),
  ]);
  const operationsHash = `sha256:${sha256Hex(confirmationBytes)}`;
  const matched =
    confirmation?.decision === "confirm" && confirmation.operationsHash === operationsHash;
  return {
    status: matched ? ("confirmed" as const) : ("needs_confirmation" as const),
    ...address,
    originalChangesetId: original.changeset.changesetId,
    changeset: result.changeset,
    changesetHash: result.changesetHash,
    operationsHash,
    confirmationDocument: new TextDecoder().decode(confirmationBytes),
    commands,
    questions,
    answers: questions.map((q) => ({
      questionId: q.questionId,
      choice: "apply_proposed" as const,
    })),
    resolved,
  };
}
