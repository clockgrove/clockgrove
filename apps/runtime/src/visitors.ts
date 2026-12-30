import { AuthorizationRefusedError, type InstalledVisitorPolicy } from "@clockgrove/application";
import type { BringingPolicy, MediaKind, Narrator } from "@clockgrove/contracts";
import {
  type VisitorBody,
  type VisitorCrossing,
  visitedPlace,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  type CarryingFact,
  FACT_SENSES,
  indexVisitorMap,
  observedPlace,
  type VisitorMap,
  type VisitorObserver,
  visitorBodySenses,
} from "@clockgrove/kernel";
import type { InstalledWorldResources } from "@clockgrove/persistence";
import {
  BEHAVIOR_POLICY_TYPE,
  decodeResource,
  parseVisitorPolicy,
  type SpaceEntry,
  VISITOR_POLICY_TYPE,
  type VisitorPolicy,
} from "@clockgrove/world-pack-sdk";
import { skeleton } from "unicode-spoof-checker";

export const VISITOR_DENIED = "You do not have permission to visit this world.";

export function visitorPolicyOf(
  policies: readonly unknown[],
): (VisitorPolicy & { readonly livingSounds?: boolean }) | undefined {
  const policy = policies.find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === VISITOR_POLICY_TYPE,
  );
  if (policy === undefined) return undefined;
  const declared = parseVisitorPolicy(policy);
  return declared.standingSounds?.length ? { ...declared, livingSounds: true } : declared;
}

/** The world's behavior policy among its installed `policies`. */
export function behaviorPolicyOf(policies: readonly unknown[]): WorldBehaviorPolicy | undefined {
  return (policies as readonly { type?: unknown; policy?: WorldBehaviorPolicy }[]).find(
    (value) => value?.type === BEHAVIOR_POLICY_TYPE,
  )?.policy;
}

/** The media kinds the world's visitor policy allows; none without a policy or a declaration. */
export function allowedMediaOf(policies: readonly unknown[]): readonly MediaKind[] {
  return visitorPolicyOf(policies)?.allowedMedia ?? [];
}

/** The media kinds the world's visitor policy grants a shared-space guest; none unless it says so. */
export function guestMediaOf(policies: readonly unknown[]): readonly MediaKind[] {
  return visitorPolicyOf(policies)?.guestMedia ?? [];
}

/** What the world's visitor policy lets visitors bring; undefined when it declares nothing. */
export function bringingOf(policies: readonly unknown[]): BringingPolicy | undefined {
  return visitorPolicyOf(policies)?.bringing;
}

/** The installed pack's rooms, each with the frame it is laid out on. */
export function installedSpaces({ resources }: Pick<InstalledWorldResources, "resources">) {
  return resources
    .filter(({ kind }) => kind === "spaces")
    .map(({ content, path, id, version }) => {
      // Installed resources have passed pack validation. A root omits parent on disk.
      const { frame, parent } = decodeResource(content, path) as Pick<
        SpaceEntry,
        "frame" | "parent"
      >;
      return { id, version, frame, parent: parent ?? null };
    });
}

/** What the world's behavior policy says of things: amounts, currency and ownership. */
function declaredThings({ resources }: InstalledWorldResources): Pick<
  WorldBehaviorPolicy,
  "amounts" | "ownership" | "shops"
> & {
  stallMoney?: string;
} {
  for (const { kind, content, path } of resources) {
    if (kind !== "policies") continue;
    const value = decodeResource(content, path) as { type?: unknown; policy?: unknown };
    if (value?.type !== BEHAVIOR_POLICY_TYPE) continue;
    const { amounts, ownership, shops } = value.policy as WorldBehaviorPolicy;
    return {
      ...(shops && { shops, stallMoney: shops.money }),
      ...(amounts && { amounts }),
      ...(ownership && { ownership }),
    };
  }
  return {};
}

export function secretElementsOf(facts?: readonly CarryingFact[]) {
  return new Set(
    facts?.flatMap(({ subject, fact, secret }) =>
      secret && ["material", "capacity", "amount", "holds", "heat", "wetness"].includes(fact)
        ? [subject]
        : [],
    ),
  );
}

/** The installed pack's visitors; given its plain `facts`, a look knows what their bodies sense. */
export function installedVisitors(
  installed: InstalledWorldResources,
  facts?: readonly CarryingFact[],
): InstalledVisitorPolicy {
  const policies = installed.resources.flatMap(({ kind, content, path }) =>
    kind === "policies" ? [decodeResource(content, path)] : [],
  );
  const declared = visitorPolicyOf(policies);
  if (declared) {
    const bodySenses = facts ? visitorBodySenses({ facts }) : FACT_SENSES;
    const secretElements = secretElementsOf(facts);
    const behavior = behaviorPolicyOf(policies);
    const policy = {
      ...(behavior?.ecology && { ecology: behavior.ecology }),
      ...(behavior?.lifecycle && { lifecycle: behavior.lifecycle }),
      ...(secretElements.size && { secretElements }),
      ...declared,
      ...(declared.carrying && facts && { facts }),
      ...declaredThings(installed),
      ...(bodySenses.length < FACT_SENSES.length && { bodySenses }),
    };
    // The pack is indexed as it is loaded, so not even the first act on a kept world walks it.
    indexVisitorMap(policy);
    return {
      contentHash: installed.contentHash,
      playerNameSkeleton: skeleton,
      ...(installed.shopQuoteSalt && { shopQuoteSalt: installed.shopQuoteSalt }),
      policy,
      ...(facts && { facts }),
      spaceDefinitions: installedSpaces(installed),
    };
  }
  throw new AuthorizationRefusedError(VISITOR_DENIED);
}

/** The voices the pack offers its players, as a look and a turn tell them. */
export const narratorOf = (policy: VisitorMap): { readonly narrator?: Narrator } =>
  "narrator" in policy ? { narrator: policy.narrator as Narrator } : {};

/** A map read sees only the local room afresh. The rest comes from the visitor's own history. */
export function visitorPlaces(
  policy: VisitorMap,
  state: WorldState,
  body: VisitorBody | undefined,
  observer: VisitorObserver,
  earlier: readonly { place: unknown; crossings: readonly VisitorCrossing[] }[] = [],
) {
  const places = new Map(body?.places?.map((place) => [place.spaceId, place]));
  if (body?.spaceId) {
    const here = observedPlace(policy, body.spaceId, state, observer);
    if (here) places.set(here.spaceId, here);
  }
  const taken = new Set(
    body?.crossings.map(({ fromSpaceId, exit, spaceId }) =>
      JSON.stringify([fromSpaceId, exit, spaceId]),
    ),
  );
  const previous = new Set<string>();
  for (const { place: prior, crossings } of earlier) {
    const place = visitedPlace.parse(prior);
    if (places.has(place.spaceId)) continue;
    places.set(place.spaceId, place);
    previous.add(place.spaceId);
    for (const { fromSpaceId, exit, spaceId } of crossings) {
      taken.add(JSON.stringify([fromSpaceId, exit, spaceId]));
    }
  }
  return [...places.values()].map(({ spaceId, name, light, exits }) => ({
    ...(previous.has(spaceId) && { fromBefore: true }),
    spaceId,
    name,
    light,
    exits: exits.map(({ name, to }) => ({
      name,
      taken: taken.has(JSON.stringify([spaceId, name, to])),
      ...(places.has(to) && { to }),
    })),
  }));
}
