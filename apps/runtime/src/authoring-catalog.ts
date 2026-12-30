import { type BranchChangesetCatalog, canonicalBytes } from "@clockgrove/application";
import { isAuthoringCommandType } from "@clockgrove/contracts";
import {
  type AmountsPolicy,
  type ArchetypeDefinition,
  type AuthoringDefinitions,
  decodeStructuralRelationshipCatalog,
  decodeSuccessorPolicy,
  type RuleDefinition,
  STRUCTURAL_RELATIONSHIPS_TYPE,
  SUCCESSOR_POLICY_TYPE,
  type TraitDefinition,
} from "@clockgrove/domain";
import { sha256Hex, worldRegistryIdentity } from "@clockgrove/kernel";
import type { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import {
  applyMaterialClasses,
  decodeResource,
  type MaterialClassRecord,
} from "@clockgrove/world-pack-sdk";

function installedSchedules(
  resources: Awaited<
    ReturnType<PostgreSqlWorldOwnerReader["installedAuthoringResources"]>
  >["resources"],
): readonly RuleDefinition[] {
  return resources
    .filter((r) => r.kind === "rules")
    .map((r) => decodeResource(r.content, r.path) as RuleDefinition)
    .filter((rule) => rule.trigger.kind === "schedule");
}

/** Source declarations for the addressed installed pack, never declarations supplied by a changeset. */
export function installedChangesetCatalog(
  installed: Awaited<ReturnType<PostgreSqlWorldOwnerReader["installedAuthoringResources"]>>,
  configuration: Pick<BranchChangesetCatalog, "commands" | "commandEffects">,
  historicalAssetIds: readonly string[] = [],
): BranchChangesetCatalog {
  const retained = installed.authoringDeclarations;
  const assets = retained?.assets ?? historicalAssetIds.map((id) => ({ id }));
  const verifiedAssets =
    sha256Hex(
      canonicalBytes({
        kind: "clockgrove.world-pack.asset-manifest",
        version: 1,
        assets,
        ...(retained?.cueBindings?.length ? { cueBindings: retained.cueBindings } : {}),
      }),
    ) === installed.assetManifestHash;
  if (retained && !verifiedAssets)
    throw new Error("installed authoring asset manifest hash mismatch");
  const ids = (kind: string) => installed.resources.filter((r) => r.kind === kind).map((r) => r.id);
  const pins = (kind: string) =>
    installed.resources.filter((r) => r.kind === kind).map((r) => `${r.id}@${r.version}`);
  const componentTypes = new Set((retained?.components ?? []).map((c) => `${c.type}@${c.version}`));
  let relationshipKinds: readonly string[] = [];
  let relationships: readonly string[] = [];
  let amounts: AmountsPolicy | undefined;
  const policySlots = new Set<string>();
  const policyRefs: string[] = [];
  for (const resource of installed.resources) {
    const document = decodeResource(resource.content, resource.path) as {
      type?: string;
      types?: Record<string, unknown>;
      components?: Record<string, { type: string; version: number }>;
      policy?: {
        amounts?: AmountsPolicy;
        lifecycle?: { kinds?: readonly { successorRule: string | null }[] };
      };
    };
    if (resource.kind === "policies") {
      if (document.type === "clockgrove.world-behavior-policy") amounts = document.policy?.amounts;
      if (document.type === SUCCESSOR_POLICY_TYPE)
        policyRefs.push(`${resource.id}@${resource.version}`);
      if (document.type === STRUCTURAL_RELATIONSHIPS_TYPE) {
        const declaration = decodeStructuralRelationshipCatalog(document);
        relationshipKinds = declaration.kinds;
        relationships = declaration.relationships.map((r) => r.id);
      }
      if (
        document.type === "clockgrove.world-behavior-policy" &&
        document.policy?.lifecycle?.kinds?.some((kind) => kind.successorRule !== null)
      )
        policySlots.add("lifecycle.successor");
    }
    if (["archetypes", "traits", "actors"].includes(resource.kind)) {
      for (const component of Object.values(document.components ?? {})) {
        componentTypes.add(`${component.type}@${component.version}`);
      }
    }
  }
  const kernel = new Set(
    worldRegistryIdentity().commands.map(([type, version]) => `${type}@${version}`),
  );
  const usable = (item: { type: string; version: number }) =>
    !isAuthoringCommandType(item.type) && kernel.has(`${item.type}@${item.version}`);
  return {
    packContentHash: installed.contentHash,
    commands: configuration.commands.filter(usable),
    commandEffects: configuration.commandEffects.filter(usable),
    pack: {
      archetypes: pins("archetypes"),
      componentTypes: [...componentTypes],
      relationshipKinds: [...relationshipKinds],
      assets: verifiedAssets ? assets.map((a) => a.id) : [],
      policies: policyRefs,
      components: [],
      relationships,
      rules: ids("rules"),
      schedules: installedSchedules(installed.resources).map((r) => r.id),
      assetBindings: [],
      policySlots: [...policySlots],
    },
  };
}

/** These resource bytes were validated and pinned during pack installation. */
export function installedAuthoringDefinitions(
  installed: Awaited<ReturnType<PostgreSqlWorldOwnerReader["installedAuthoringResources"]>>,
  catalog: Pick<BranchChangesetCatalog["pack"], "assets" | "componentTypes" | "relationshipKinds">,
  relationshipSpaceId: string,
): AuthoringDefinitions {
  const definitions = (kind: string) =>
    installed.resources
      .filter((r) => r.kind === kind)
      .map((r) => decodeResource(r.content, r.path));
  // The build's recorded material classes fill the physics surface the resource bytes leave free text.
  const materialClasses = (installed.authoringDeclarations?.materialClasses ??
    []) as readonly MaterialClassRecord[];
  const archetypes = applyMaterialClasses(
    definitions("archetypes") as ArchetypeDefinition[],
    materialClasses,
    amounts,
  );
  const traits = applyMaterialClasses(
    definitions("traits") as TraitDefinition[],
    materialClasses,
    amounts,
  );
  const traitByPin = new Map(traits.map((t) => [`${t.id}@${t.version}`, t]));
  const traitPortal = new Map<string, boolean>();
  const declaresPortal = (def: Pick<ArchetypeDefinition, "traits" | "components">): boolean =>
    !!def.components["clockgrove.portal"] ||
    def.traits.some((pin) => {
      const key = `${pin.id}@${pin.version}`;
      if (!traitPortal.has(key)) {
        const trait = traitByPin.get(key);
        traitPortal.set(key, !!trait && declaresPortal(trait));
      }
      return traitPortal.get(key) === true;
    });
  const portalArchetypes = new Set(
    archetypes.filter(declaresPortal).map((a) => `${a.id}@${a.version}`),
  );
  for (const actor of definitions("actors") as {
    archetype: { id: string; version: number };
    overrides?: { type: string }[];
  }[])
    if (actor.overrides?.some((o) => o.type === "clockgrove.portal"))
      portalArchetypes.add(`${actor.archetype.id}@${actor.archetype.version}`);
  const spaceRegions: Record<string, string> = Object.create(null);
  for (const space of definitions("spaces") as {
    id: string;
    regions: { regionId: string; parent?: unknown }[];
  }[]) {
    const roots = space.regions.filter((region) => !region.parent);
    if (roots.length === 1) spaceRegions[space.id] = roots[0]!.regionId;
  }
  return {
    archetypes,
    portalArchetypes: [...portalArchetypes],
    spaceRegions,
    traits,
    successorPolicies: installed.resources
      .filter((r) => r.kind === "policies")
      .flatMap((r) => {
        const document = decodeResource(r.content, r.path);
        if (
          typeof document !== "object" ||
          document === null ||
          !("type" in document) ||
          document.type !== SUCCESSOR_POLICY_TYPE
        )
          return [];
        return [{ policyRef: `${r.id}@${r.version}`, rule: decodeSuccessorPolicy(document) }];
      }),
    assets: catalog.assets,
    componentTypes: catalog.componentTypes,
    relationshipKinds: catalog.relationshipKinds,
    relationshipSpaceId,
    scheduledRules: installedSchedules(installed.resources),
  };
}
