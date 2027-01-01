import type { ObjectId, SpaceId, SpatialFrameId, WorldPersonaId } from "@clockgrove/contracts";
import { type Holder, type WorldEntity, type WorldState, withContents } from "@clockgrove/domain";
import { PIECE_ARCHETYPE } from "../breakage.js";
import { isBroughtArchetype } from "../brought.js";
import { isAsh } from "./ash.js";
import { withFastenings } from "./fastenings.js";
import type { VisitorSenses } from "./knowledge.js";
import type { CarryingMap } from "./loads.js";
import { consentDenial } from "./owning.js";

/** Only inventory roots have a holder. Descendants retain their physical parent. */
// package-export
export interface Possession {
  readonly objectId: ObjectId;
  readonly holder: Holder;
  readonly gift?: true;
}

/** The caller resolves the route, frame and recipient presence in this timeline. */
// package-export
export type MobilityAction =
  | { readonly kind: "pickup"; readonly objectId: ObjectId }
  | { readonly kind: "drop"; readonly objectId: ObjectId }
  | {
      readonly kind: "placeInContainer" | "removeFromContainer";
      readonly objectId: ObjectId;
      readonly containerId: ObjectId;
    }
  | {
      readonly kind: "give";
      readonly objectId: ObjectId;
      readonly recipient: Holder;
      /**
       * What the recipient already bears with another and how many hands they keep on ways they
       * steady (together.md), counted against what they can carry. `hold`: they hold it for the
       * giver, so a character takes it without accepting gifts.
       */
      readonly recipientShared?: readonly ObjectId[];
      readonly recipientSteadying?: number;
      /** Address load refusals to the visitor answering an offer. */
      readonly acceptingGift?: true;
      readonly hold?: true;
    }
  | {
      readonly kind: "crossSpace";
      readonly spaceId: SpaceId;
      readonly frameId: SpatialFrameId;
      /** The exit taken from the visitor's room, whose way a carrying world reads. */
      readonly exit?: string;
    };

/** Follow the pre-move containment chain to the inventory root. */
// package-export
export function inventoryRoot<Id extends string>(id: Id, parent: (id: Id) => Id | undefined): Id {
  const seen = new Set<Id>();
  let root = id;
  while (!seen.has(root)) {
    seen.add(root);
    const next = parent(root);
    if (next === undefined) break;
    root = next;
  }
  return root;
}

/** What crosses into the doer's hands, including the contents of anything carried. */
// package-export
export function inventoryMove(action: MobilityAction, carries: (id: ObjectId) => boolean) {
  switch (action.kind) {
    case "placeInContainer":
      if (!carries(action.containerId)) return "put";
      break;
    case "pickup":
    case "removeFromContainer":
      break;
    default:
      return undefined;
  }
  return carries(action.objectId) ? "repack" : "take";
}

type Rule = MobilityAction["kind"] | "moveWithinSpace";
interface Binding {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly scopeType: "world" | "space" | "role" | "persona" | "archetype" | "object";
  readonly scopeId: string;
  readonly rules: Readonly<Partial<Record<Rule, "inherit" | "allow" | "deny">>>;
}

/** Structural subset of the installed visitor policy. */
// package-export
export interface VisitorMobility {
  readonly bindings: readonly Binding[];
  readonly archetypes: readonly {
    readonly id: string;
    readonly mobility: "anchored" | "space" | "world";
    readonly container?: { readonly open: boolean; readonly placement?: "on" | "in" };
  }[];
  readonly acceptsGifts: readonly string[];
  /** Containers a fastening holds shut or has let open, by object id, whatever their archetype says. */
  readonly lids?: readonly { readonly objectId: string; readonly open: boolean }[];
  /** Things a fastened chain, nail or lock holds to another, as each tie's two ends. */
  readonly ties?: readonly { readonly objectId: string; readonly to: string }[];
}

/** Whether `entity` is a container standing open: its lid's say, else its archetype's. */
// package-export
export function containerOpen(mobility: VisitorMobility | undefined, entity: WorldEntity) {
  const container = mobility?.archetypes.find(({ id }) => id === archetype(entity))?.container;
  if (!container) return false;
  return (
    mobility?.lids?.find(({ objectId }) => objectId === entity.objectId)?.open ?? container.open
  );
}

/** Physical state and its matching branch-local inventory projection. */
// package-export
export interface MobilityState {
  readonly state: WorldState;
  readonly possessions: readonly Possession[];
}

interface SpaceReference {
  readonly id: string;
  readonly version: number;
}

interface InstalledSpace extends SpaceReference {
  readonly parent: SpaceReference | null;
  readonly frame?: { readonly frameId: string };
}

export type InstalledMap = CarryingMap & {
  readonly spaceDefinitions: readonly InstalledSpace[];
};

export interface Visitor {
  /** An independent character has no player permissions. */
  readonly resident?: boolean;
  readonly senses: VisitorSenses;
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly roles: readonly string[];
  readonly presentPersonas: readonly WorldPersonaId[];
  /** Things this visitor bears with another person, held by either of them (together.md). */
  readonly shared?: readonly ObjectId[];
  /** How many of their hands are kept on ways they steady, which carry nothing else. */
  readonly steadying?: number;
  /** What others carry through a way at once with this visitor: the way bears it too. */
  readonly alongside?: readonly ObjectId[];
  /**
   * It is a character doing what the persona `by` asked, with its own kind of `body`: `personaId`
   * stands for the character, and what it may do is what the asker may do.
   */
  readonly asked?: { readonly by: WorldPersonaId; readonly body: string };
}

const verbs = {
  pickup: "pick up objects",
  drop: "drop carried objects",
  give: "give objects",
  placeInContainer: "put objects in containers",
  removeFromContainer: "take objects out of containers",
  moveWithinSpace: "move objects within this room",
  crossSpace: "carry objects between rooms",
};

export function archetype(entity: WorldEntity) {
  return entity.archetypeId.split("@")[0]!;
}

type Ceiling = VisitorMobility["archetypes"][number]["mobility"];
const ceilings = new WeakMap<VisitorMobility["archetypes"], ReadonlyMap<string, Ceiling>>();

/** Index once per pack, since a scene checks every visible thing for several offers. */
function ceilingByKind({ archetypes }: VisitorMobility) {
  let index = ceilings.get(archetypes);
  if (!index) {
    index = new Map(archetypes.map(({ id, mobility }) => [id, mobility]));
    ceilings.set(archetypes, index);
  }
  return index;
}

/** Pack limits take precedence over portable engine kinds and the caller's unlisted default. */
// package-export
export function ceilingOf(
  policy: Pick<InstalledMap, "mobility">,
  archetypeId: string,
  unlisted?: "anchored" | "world",
): Ceiling;
export function ceilingOf(
  policy: Pick<InstalledMap, "mobility">,
  archetypeId: string,
  unlisted: null,
): Ceiling | null;
export function ceilingOf(
  { mobility }: Pick<InstalledMap, "mobility">,
  archetypeId: string,
  unlisted: "anchored" | "world" | null = "anchored",
) {
  const id = archetypeId.split("@")[0]!;
  return (
    (mobility && ceilingByKind(mobility).get(id)) ??
    (isBroughtArchetype(archetypeId) || archetypeId === PIECE_ARCHETYPE ? "world" : unlisted)
  );
}

/** List directly held objects in stable identity order. */
// package-export
export function visitorInventory(possessions: readonly Possession[], personaId: WorldPersonaId) {
  return possessions
    .flatMap(({ objectId, holder }) =>
      holder.kind === "persona" && holder.personaId === personaId ? [objectId] : [],
    )
    .sort();
}

/** A held key or tool can still be carried after its use is gone. */
export function carriesUsable({ state, possessions }: MobilityState, personaId: WorldPersonaId) {
  const carried = new Set<string>(visitorInventory(possessions, personaId));
  return (id: string) => carried.has(id) && !isAsh(state, id);
}

interface PlacedBinding {
  readonly binding: Binding;
  readonly position: number;
}
type BindingIndex = ReadonlyMap<
  Binding["scopeType"],
  ReadonlyMap<string, readonly PlacedBinding[]>
>;
const bindingIndexes = new WeakMap<readonly Binding[], BindingIndex>();

/** A pack's bindings by scope, built once per pack, so an act reads only those on what it touches. */
function bindingsOf(bindings: readonly Binding[]): BindingIndex {
  const index = bindingIndexes.get(bindings);
  if (index !== undefined) return index;
  const built = new Map<Binding["scopeType"], Map<string, PlacedBinding[]>>();
  for (const [position, binding] of bindings.entries()) {
    const scopes = built.get(binding.scopeType) ?? new Map<string, PlacedBinding[]>();
    built.set(binding.scopeType, scopes);
    scopes.set(binding.scopeId, [...(scopes.get(binding.scopeId) ?? []), { binding, position }]);
  }
  bindingIndexes.set(bindings, built);
  return built;
}

/** Builds the index of a pack's bindings; `indexVisitorMap` calls it. */
// package-export
export function indexVisitorBindings({ mobility }: Pick<InstalledMap, "mobility">): void {
  if (mobility !== undefined) bindingsOf(mobility.bindings);
}

export function resolve(
  policy: InstalledMap,
  visitor: Pick<Visitor, "spaceId" | "personaId" | "roles" | "asked" | "resident">,
  action:
    | { readonly kind: "recall"; readonly from: SpaceId; readonly home: SpaceId }
    | { readonly kind: "moveWithinSpace" }
    | Exclude<MobilityAction, { readonly kind: "crossSpace" }>
    | { readonly kind: "crossSpace"; readonly spaceId: SpaceId },
  objects: readonly WorldEntity[],
) {
  const bindings = bindingsOf(policy.mobility?.bindings ?? []);
  const spaces = new Map<string, Map<number, InstalledSpace>>();
  for (const space of policy.spaceDefinitions) {
    const versions = spaces.get(space.id) ?? new Map<number, InstalledSpace>();
    versions.set(space.version, space);
    spaces.set(space.id, versions);
  }
  const rooms = new Set<InstalledSpace>();
  function includeAncestry(id: string): boolean {
    // Visitor endpoints identify rooms by ID alone. Parent references pin a version.
    const endpoints = spaces.get(id);
    if (endpoints?.size !== 1) return false;
    let room = endpoints.values().next().value;
    const path = new Set<InstalledSpace>();
    while (room && !rooms.has(room)) {
      if (path.has(room)) return false;
      path.add(room);
      if (!room.parent) break;
      room = spaces.get(room.parent.id)?.get(room.parent.version);
    }
    if (!room) return false;
    for (const visited of path) rooms.add(visited);
    return true;
  }
  const known =
    includeAncestry(visitor.spaceId) &&
    (action.kind !== "recall" || (includeAncestry(action.from) && includeAncestry(action.home))) &&
    (action.kind !== "crossSpace" || includeAncestry(action.spaceId));
  const matching = (type: Binding["scopeType"], ids: readonly string[]) =>
    [...new Set(ids)]
      .flatMap((id) => bindings.get(type)?.get(id) ?? [])
      .sort((left, right) => left.position - right.position)
      .map(({ binding }) => binding);
  const chain = [
    ...matching("world", [...(bindings.get("world")?.keys() ?? [])]),
    ...matching(
      "space",
      [...rooms].map((room) => room.id),
    ),
    ...matching("role", visitor.roles),
    ...matching("persona", visitor.resident ? [] : [visitor.asked?.by ?? visitor.personaId]),
    ...matching("archetype", objects.map(archetype)),
    ...matching(
      "object",
      objects.map((o) => o.objectId),
    ),
  ];
  const versions = chain.map(({ policyId, policyVersion, scopeType, scopeId }) => ({
    policyId,
    policyVersion,
    scopeType,
    scopeId,
  }));
  if (!known) return { versions, denial: "The room hierarchy is unavailable." };
  const rules: Rule[] = action.kind === "recall" ? ["give", "drop"] : [action.kind];
  if (action.kind === "recall" && action.from !== action.home) rules.push("crossSpace");
  if (action.kind !== "crossSpace" && action.kind !== "moveWithinSpace")
    rules.push("moveWithinSpace");
  for (const binding of chain) {
    const denied = rules.find((rule) =>
      binding.scopeType === "world"
        ? binding.rules[rule] !== "allow"
        : binding.rules[rule] === "deny",
    );
    if (denied)
      return {
        versions,
        binding: { policyId: binding.policyId, policyVersion: binding.policyVersion, rule: denied },
        playerReason: `Visitors cannot ${verbs[denied]} here.`,
        denial: `Visitors cannot ${verbs[denied]} here under ${binding.policyId}@${binding.policyVersion}.`,
      };
  }
  return {
    versions,
    denial:
      chain[0]?.scopeType === "world" ? null : "No world mobility policy permits this action.",
  };
}

/** Why `giver` may not hand over what they hold, `objectId` and all that is in it, else undefined. */
export function givingDenial(
  policy: InstalledMap,
  state: WorldState,
  giver: Visitor,
  objectId: ObjectId,
  recipient: Holder,
): string | undefined {
  const ids = withContents(state.entities, [objectId]);
  const things = state.entities.filter((entity) => ids.has(entity.objectId));
  const action = { kind: "give", objectId, recipient };
  const { denial } = resolve(policy, giver, action as MobilityAction, things);
  if (denial !== null) return denial;
  if (things.some((entity) => entity.actor || entity.conversationMode))
    return "That object is unavailable here.";
  const kept = consentDenial(withFastenings(policy, state), state, giver, ids, recipient);
  if (kept) return kept.reason;
  return things.some(({ archetypeId }) => ceilingOf(policy, archetypeId) === "anchored")
    ? "That object is fixed in place."
    : undefined;
}
