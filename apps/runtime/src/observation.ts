import {
  type ArtifactStore,
  AuthorizationRefusedError,
  clockRunsOnItsOwn,
  decodeCanonicalNode,
  installedWorldBehaviorPack,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  JournalRouteNotFoundError,
  joinPartitionCognition,
  type PartitionScope,
  PartitionStateIntegrityError,
  placeSpeedPercent,
  type RuntimeAuthorizationContext,
  type StoredEvent,
  shownWithout,
  VISITOR_REFEREE,
  VISITOR_USE,
  visitorStanding,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type ChangeViewedSpace,
  decodeOpaqueId,
  decodeScenePatch,
  decodeSceneProjection,
  type EcologyObservation,
  type EntitySelection,
  type EntitySelectionRequest,
  type EventId,
  type FollowDisposition,
  isSharedSceneEligible,
  type LivingScene,
  type LivingSpatialFrame,
  type ObjectId,
  type PerceptionRecordedPayload,
  PRIVACY_CATEGORIES,
  type PrincipalId,
  SCENE_CLIENT_VERSION,
  SCENE_PROJECTION_VERSION,
  type SceneActivity,
  type SceneConnectionView,
  type SceneProjection,
  type SceneRoute,
  SELECTION_EVIDENCE,
  type SelectionNeeds,
  type SelectionPlant,
  type SelectionWellbeing,
  type WorldAwaySummary,
  type WorldDayFeed,
  type WorldDirectory,
  type WorldFeedCategory,
  type WorldFeedItem,
  type WorldStatus,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  countInWords,
  isBuiltInKind,
  isWorldDecisionEvent,
  livingPhysics,
  type TradeMoves,
  validateWorldPromise,
  visibleStructuralRelationships,
  WORLD_FEED_EVENT_TYPES,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  worldEventFeedCategory,
} from "@clockgrove/domain";
import {
  canonicalBytes,
  lookAsVisitor,
  sha256Hex,
  usesVisitorSenses,
  visitorItem,
  visitorsOf,
} from "@clockgrove/kernel";
import {
  type HydratedWorldOwner,
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlFeedCursors,
  PostgreSqlJournalRangeSource,
  PostgreSqlObjectHistoryReader,
  PostgreSqlSummaryEvents,
  PostgreSqlWorldDirectoryReader,
  PostgreSqlWorldOwnerReader,
  worldMode,
} from "@clockgrove/persistence";
import {
  decodeResource,
  describePerception,
  ECOLOGY_ENVELOPE_POLICY_TYPE,
  parseEcologyEnvelopePolicy,
} from "@clockgrove/world-pack-sdk";
import { awayNames, awayVisitors } from "./away-visitors.js";
import { OBSERVE_GRANT, publicAmount } from "./inspector.js";
import { interactionsOf } from "./interactions.js";
import type { KeptLooks } from "./kept-looks.js";
import { installedMaterialityPolicy, rankMaterialFeed } from "./material-feed.js";
import { playDestination } from "./play-caller.js";
import {
  decideSceneAudience,
  privateCognitionOf,
  type SceneAudienceDecision,
  type SceneAuthorityFacts,
} from "./scene-audience.js";
import { visitorSoundSource } from "./scene-cues.js";
import { type SceneReadResult, scenePatchOperations } from "./scene-delivery.js";
import {
  connectionScopeOf,
  followDispositionOf,
  isNestedTarget,
  sceneHierarchyOf,
} from "./scene-navigation.js";
import { sceneHistoryPage, scenePositions } from "./scene-positions.js";
import { sceneSurfaces } from "./scene-surfaces.js";
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import { assertWorldCommandContext, PostgreSqlCommandOwner } from "./world-commands.js";

/** The installed behavior policy of the scene's world. */
export async function scenePolicy(
  reader: PostgreSqlWorldOwnerReader,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
): Promise<WorldBehaviorPolicy> {
  const installed = await reader.installedResources(authorization, scope, [
    "policies",
    "archetypes",
  ]);
  const policies = installed.resources
    .filter(({ kind }) => kind === "policies")
    .map(({ content, path }) => decodeResource(content, path));
  return installedWorldBehaviorPack(installed, policies).policy;
}

function sceneWeather(state: WorldState, policy?: WorldBehaviorPolicy): LivingScene["weather"] {
  const { rainIntensity } = state.weather;
  const dayLength = policy?.environment?.dayLengthMs;
  if (!state.environment || dayLength === undefined) return { rainIntensity };
  const { phase, lightBand, temperatureBand } = state.environment;
  return {
    rainIntensity,
    environment: {
      phase,
      lightBand,
      temperatureBand,
      dayLengthMs: dayLength.toString(),
      timeOfDayMs: (state.simulationTime % dayLength).toString(),
    },
  };
}

interface SensoryProjection {
  readonly entities: readonly WorldEntity[];
  readonly publicIds: ReadonlyMap<ObjectId, ObjectId>;
}

function sensoryState(state: WorldState, { entities, publicIds }: SensoryProjection): WorldState {
  return {
    ...state,
    entities: entities.map((entity) => {
      if (entity.selectedAction === undefined) return entity;
      if (
        entity.selectedAction.words &&
        (entity.movement?.status === "active" ||
          (entity.selectedAction.targetObjectId &&
            !publicIds.has(entity.selectedAction.targetObjectId)))
      ) {
        const { selectedAction: _intent, ...visible } = entity;
        return visible;
      }
      // What the choice was about, and the belief behind it, stay the character's own.
      const {
        thingId: _thing,
        beliefRef: _belief,
        habit: _habit,
        workAct: _act,
        ...action
      } = entity.selectedAction;
      if (!action.targetObjectId) return { ...entity, selectedAction: action };
      const targetObjectId = publicIds.get(action.targetObjectId);
      return {
        ...entity,
        selectedAction: targetObjectId
          ? { ...action, targetObjectId }
          : { kind: action.kind, ...(action.words && { words: action.words }) },
      };
    }),
    ...(state.ecology && {
      ecology: {
        ...state.ecology,
        plants: state.ecology.plants.flatMap((plant) => {
          const objectId = publicIds.get(plant.objectId);
          return objectId ? [{ ...plant, objectId }] : [];
        }),
      },
    }),
    ...(state.scriptedCognition && {
      scriptedCognition: {
        ...state.scriptedCognition,
        // Scripted refs can embed canonical names. Keep only unaliased endpoints.
        entries: state.scriptedCognition.entries.filter(
          (entry) =>
            publicIds.get(entry.actorId) === entry.actorId &&
            publicIds.get(entry.targetObjectId) === entry.targetObjectId,
        ),
      },
    }),
  };
}

/** Request-owned current-state reads. This projection never copies a world document to the wire. */
export class PostgreSqlLivingSceneReader {
  constructor(private readonly reader: PostgreSqlWorldOwnerReader) {}

  async observe(scope: BrowserScope, context: TrustedExecutionContext): Promise<LivingScene> {
    const { scene, stored, authorization } = await this.observeCanonical(scope, context);
    const state = stored.document.state;
    if (!state.environment) return scene;
    const policy = await scenePolicy(this.reader, authorization, scope);
    return { ...scene, weather: sceneWeather(state, policy) };
  }

  async structuralRelationships(scope: BrowserScope, context: TrustedExecutionContext) {
    const { scene, stored } = await this.observeCanonical(scope, context);
    return {
      version: 1 as const,
      relationships: visibleStructuralRelationships(
        stored.document.state,
        new Set(scene.entities.map((e) => e.objectId)),
      ),
    };
  }

  async ecology(
    scope: BrowserScope,
    context: TrustedExecutionContext,
  ): Promise<EcologyObservation> {
    const { stored, authorization, scene } = await this.observeCanonical(scope, context);
    const state = stored.document.state;
    const visible = new Set(scene.entities.map((entity) => entity.objectId));
    const installed = await this.reader.installedResources(authorization, scope, "policies");
    const policies = installed.resources.map(({ content, path }) => decodeResource(content, path));
    const policy = behaviorPolicyOf(policies);
    const configured = policies.some((value) => {
      if (
        typeof value !== "object" ||
        value === null ||
        !("type" in value) ||
        value.type !== ECOLOGY_ENVELOPE_POLICY_TYPE
      )
        return false;
      parseEcologyEnvelopePolicy(value);
      return true;
    });
    return {
      version: 1,
      ...scope,
      privacyClass: "public_scene",
      revision: state.revision.toString(),
      simulationTime: state.simulationTime.toString(),
      weather: { rainIntensity: state.weather.rainIntensity },
      resources: state.entities.flatMap(({ objectId, resource }) => {
        if (!visible.has(objectId) || !resource) return [];
        const amount = publicAmount(resource.kind, resource.quantity, policy);
        return amount ? [{ objectId, ...amount }] : [];
      }),
      vegetation: (state.ecology?.plants ?? [])
        .filter((plant) => visible.has(plant.objectId))
        .map((plant) => ({
          objectId: plant.objectId,
          stage: plant.stage,
          growingMs: plant.growingMs.toString(),
          wetness: plant.wetness,
          wetnessRemainder: plant.wetnessRemainder.toString(),
          integratedAt: plant.integratedAt.toString(),
        })),
      // Complete-window analysis is unavailable; a declaration alone never proves a healthy envelope.
      envelope: configured
        ? { status: "unavailable", reason: "complete_window_measurements_unavailable" }
        : { status: "not_configured" },
    };
  }

  async observeCanonical(
    scope: BrowserScope,
    context: TrustedExecutionContext,
  ): Promise<{
    scene: LivingScene;
    sensory?: SensoryProjection;
    visitors?: NonNullable<ReturnType<typeof visitorPolicyOf>>;
    environment?: NonNullable<WorldBehaviorPolicy["environment"]>;
    stored: HydratedWorldOwner;
    authorization: RuntimeAuthorizationContext;
  }> {
    const { stored, authorization } = await this.hydrateObserved(scope, context);
    const state = stored.document.state;
    if (stored.packContentHash === undefined)
      return { scene: livingSceneOf(scope, state), stored, authorization };
    const installed = await this.reader.installedResources(authorization, scope, [
      "policies",
      "archetypes",
    ]);
    if (stored.packContentHash !== installed.contentHash)
      throw new AuthorizationRefusedError("scene pack changed");
    const policies = installed.resources
      .filter((r) => r.kind === "policies")
      .map((r) => decodeResource(r.content, r.path));
    const policy = visitorPolicyOf(policies);
    const environment = behaviorPolicyOf(policies)?.environment;
    if (!policy || !usesVisitorSenses(policy))
      return {
        scene: livingSceneOf(scope, state),
        stored,
        authorization,
        ...(policy && { visitors: policy }),
        ...(environment && { environment }),
      };

    const { worldMembershipId, personaId, callerKind, authentication } = context;
    const seen =
      worldMembershipId && personaId
        ? await this.reader
            .visitorView(
              { ...authorization, callerKind, authentication },
              { ...scope, partitionId: stored.partitionId, worldMembershipId, personaId },
              stored,
            )
            .catch((error: unknown) => {
              if (error instanceof AuthorizationRefusedError) return undefined;
              throw error;
            })
        : undefined;
    const possessions = seen?.possessions;
    const observer = personaId && seen ? { personaId, senses: seen.senses } : undefined;
    const anchor = seen?.body?.spaceId ?? scope.spaceId;
    const view = lookAsVisitor(policy, anchor, state, possessions, observer ?? "public");
    const held = new Set(possessions?.map((item) => item.objectId));
    const visible = new Set(
      view.ok && view.spaceId === scope.spaceId ? view.entities.map((item) => item.id) : [],
    );
    const items = new Map(policy.entities.map((item) => [item.id, item]));
    const labels = new Map<ObjectId, string>();
    const publicIds = new Map<ObjectId, ObjectId>();
    const entities = state.entities.flatMap((entity) => {
      if (
        entity.spaceId !== scope.spaceId ||
        entity.containment?.containerId ||
        (entity.lifecycle && entity.lifecycle.status !== "active") ||
        held.has(entity.objectId)
      )
        return [];
      const item = items.get(entity.objectId);
      const publicItem = item && visitorItem(policy, observer, item, true);
      if (!publicItem || !visible.has(publicItem.id) || labels.has(publicItem.id)) return [];
      labels.set(publicItem.id, publicItem.name);
      // A group occupies a visible pose but has no individual capabilities or activity.
      if (item?.group)
        return [
          {
            objectId: publicItem.id,
            archetypeId: "visitor-object",
            spaceId: entity.spaceId,
            pose: entity.pose,
          },
        ];
      publicIds.set(entity.objectId, publicItem.id);
      return [
        {
          ...entity,
          objectId: publicItem.id,
          archetypeId: publicItem.id === entity.objectId ? entity.archetypeId : "visitor-object",
        },
      ];
    });
    const physical = livingSceneOf(scope, { ...state, entities });
    const scene = {
      ...physical,
      entities: physical.entities.map((entity) => ({
        ...entity,
        presentation: { ...entity.presentation, label: labels.get(entity.objectId)! },
      })),
    };
    return {
      scene,
      stored,
      authorization,
      ...(environment && { environment }),
      visitors: policy,
      sensory: { entities, publicIds },
    };
  }

  /** The scene's authority: the observe grant for `scope` and a public-scene privacy ceiling. */
  async hydrateObserved(
    scope: BrowserScope,
    context: TrustedExecutionContext,
  ): Promise<{ stored: HydratedWorldOwner; authorization: RuntimeAuthorizationContext }> {
    assertWorldCommandContext(context, scope, OBSERVE_GRANT);
    if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
      throw new AuthorizationRefusedError("public scene refused");
    const authorization = {
      tenantId: context.tenantId,
      principalId: context.principalId,
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    if (!(await this.reader.isReady(authorization, scope)))
      throw new JournalRouteNotFoundError(scope.spaceId);
    const stored = await this.reader.hydrate(authorization, scope);
    // A branch keeps in its own state what was deleted from the live world since; nobody sees it.
    if (!scope.timelineId.startsWith("branch:")) return { stored, authorization };
    const withdrawn = await this.reader.withdrawnThings(authorization, scope);
    const state = shownWithout(stored.document.state, withdrawn);
    return { stored: { ...stored, document: { ...stored.document, state } }, authorization };
  }
}

/** The plain-words text of a feed item whose event lacks the fields its sentence needs. */
export const FEED_FALLBACKS: Readonly<Record<WorldFeedCategory, string>> = {
  weather: "The weather changed.",
  routine: "A routine was chosen.",
  wellbeing: "An actor's wellbeing changed.",
  growth: "A plant grew.",
  movement: "Something moved.",
  portal: "A portal changed.",
  resource: "A resource changed.",
  lifecycle: "A life changed.",
  object: "Something new appeared.",
};

/** The kernel event's payload fields of a world-command journal event, when it has them. */
export function kernelPayloadOf(event: StoredEvent): object | undefined {
  if (
    typeof event.payload !== "object" ||
    event.payload === null ||
    !("kernelEvent" in event.payload)
  )
    return undefined;
  const kernel = decodeCanonicalNode(event.payload.kernelEvent);
  if (typeof kernel !== "object" || kernel === null || !("payload" in kernel)) return undefined;
  const payload = kernel.payload;
  return typeof payload === "object" && payload !== null ? payload : undefined;
}

function entityHistoryPayloadOf(event: StoredEvent): object | undefined {
  if (event.type !== VISITOR_USE && event.type !== VISITOR_REFEREE) return kernelPayloadOf(event);
  const objectId = visitorSoundSource(event)?.targetId;
  return objectId === undefined ? undefined : { objectId };
}

/**
 * A plain sentence from the event's public payload fields, naming each entity by `nameOf` (its
 * scene label); the fixed `fallback` when the fields lack what it needs.
 */
export function feedSentence(
  type: string,
  payload: object | undefined,
  fallback: string,
  nameOf: (objectId: string) => string,
): string {
  const field = (name: string): unknown =>
    payload !== undefined && name in payload
      ? (payload as Record<string, unknown>)[name]
      : undefined;
  const str = (name: string): string | undefined => {
    const value = field(name);
    return typeof value === "string" ? value : undefined;
  };
  const named = (name: string): string | undefined => {
    const id = str(name);
    return id === undefined ? undefined : nameOf(id);
  };
  const who = named("objectId");
  const kind = str("kind");
  const Kind = kind === undefined ? undefined : kind.charAt(0).toUpperCase() + kind.slice(1);
  // How many of a declared kind there were is told as an onlooker would say it.
  const many = (quantity: unknown): string =>
    kind === undefined || isBuiltInKind(kind) || typeof quantity !== "number"
      ? String(quantity)
      : countInWords(quantity);
  const entered = field("direction") === "entered";
  const sentence = ((): string | undefined => {
    switch (type) {
      case "weather.transitioned":
        return {
          began: "It started raining.",
          ended: "The rain stopped.",
          changed: "The rain changed.",
          unchanged: "The weather turned.",
        }[str("rainChange") ?? ""];
      case "weather.changed": {
        const rain = field("rainIntensity");
        return typeof rain === "number" ? (rain > 0 ? "It is raining." : "It is dry.") : undefined;
      }
      case "environment.phase-changed":
        return str("phase") === undefined ? undefined : `It is now ${str("phase")}.`;
      case "routine.selected": {
        const action = field("action");
        if (who === undefined || typeof action !== "object" || action === null) return undefined;
        const { kind: actionKind, targetObjectId } = action as Record<string, unknown>;
        if (typeof actionKind !== "string" || actionKind === "") return undefined;
        const at = typeof targetObjectId === "string" ? ` at ${nameOf(targetObjectId)}` : "";
        const about = BELIEF_ACT_CHOICES[actionKind];
        if (about !== undefined) return `${who} ${about}${at}.`;
        return actionKind.startsWith("seek-") && actionKind.length > 5
          ? `${who} is looking for ${actionKind.slice(5).replaceAll("-", " ")}${at}.`
          : `${who} chose to ${actionKind.replaceAll("-", " ")}${at}.`;
      }
      case "needs.threshold-crossed":
        return who === undefined || str("need") === undefined
          ? undefined
          : `${who}'s ${str("need")} is urgent.`;
      case "exposure.threshold-crossed": {
        const threshold = str("threshold");
        if (who === undefined || (threshold !== "wet" && threshold !== "uncomfortable"))
          return undefined;
        if (threshold === "wet") return entered ? `${who} got wet.` : `${who} dried off.`;
        return entered ? `${who} is uncomfortable in the weather.` : `${who} is comfortable again.`;
      }
      case "health.threshold-crossed":
        return who === undefined
          ? undefined
          : entered
            ? `${who}'s health is critical.`
            : `${who} is recovering.`;
      case "growth.stage-changed":
      case "lifecycle.stage-changed":
        return who === undefined || str("stageName") === undefined
          ? undefined
          : `${who} reached its ${str("stageName")} stage.`;
      case "movement.completed":
        return who === undefined ? undefined : `${who} arrived.`;
      case "character.arrived":
      case "place.arrived":
        return who === undefined ? undefined : `${who} came in.`;
      case "movement.portal-crossed":
        return who === undefined || named("portalId") === undefined
          ? undefined
          : `${who} went through ${named("portalId")}.`;
      case "portal.opened":
      case "portal.closed":
        return named("portalId") === undefined
          ? undefined
          : `${named("portalId")} ${type === "portal.opened" ? "opened" : "closed"}.`;
      case "resource.weather-integrated":
        return who === undefined
          ? undefined
          : `${who} collected ${String(field("collected"))} water from rain; ${String(field("evaporated"))} evaporated.`;
      case "resource.offered":
        return who === undefined || Kind === undefined
          ? undefined
          : `${Kind} was offered at ${who}.`;
      case "resource.consumed":
        return who === undefined || Kind === undefined ? undefined : `${Kind} at ${who} was used.`;
      case "resource.transferred":
        return named("fromObjectId") === undefined ||
          named("toObjectId") === undefined ||
          Kind === undefined
          ? undefined
          : `${Kind} moved from ${named("fromObjectId")} to ${named("toObjectId")}.`;
      case "trade.settled": {
        const moves = field("moves") as TradeMoves | undefined;
        const poured = (moves?.changes ?? []).flatMap(({ type, payload: moved }) =>
          type === "resource.transferred" && isBuiltInKind(moved.kind)
            ? [
                `${moved.kind} moved from ${nameOf(moved.fromObjectId)} to ${nameOf(moved.toObjectId)}`,
              ]
            : [],
        );
        return poured.length === 0
          ? "Things changed hands."
          : `${poured.join(" and ")}.`.replace(/^./u, (first) => first.toUpperCase());
      }
      case "resource.boundary-exchanged":
        return who === undefined ||
          named("actorId") === undefined ||
          str("boundaryName") === undefined ||
          Kind === undefined
          ? undefined
          : `${named("actorId")} ${str("direction") === "import" ? "imported" : "exported"} ${many(field("quantity"))} ${kind} ${str("direction") === "import" ? "from" : "to"} outside the world at ${str("boundaryName")} ${str("direction") === "import" ? "into" : "from"} ${who}.`;
      case "resource.purchase-granted":
        return who === undefined || Kind === undefined
          ? undefined
          : `An outside purchase brought ${many(field("quantity"))} ${kind} into ${who}.`;
      case "resource.purchase-refunded":
        return who === undefined || Kind === undefined
          ? undefined
          : field("quantity") === 0
            ? `A purchase refund was recorded; no ${kind} was removed from ${who}.`
            : `A refund took ${many(field("quantity"))} ${kind} out of ${who}.`;
      case "amount.made": {
        const made = field("made");
        const by = named("actorId");
        const what =
          typeof made === "object" && made !== null && "kind" in made ? String(made.kind) : "";
        return by === undefined || what === "" ? undefined : `${by} made some ${what}.`;
      }
      case "amount.settled":
        return who === undefined || Kind === undefined
          ? undefined
          : `${Kind} at ${who} was ${str("change") === "make" ? "made" : "used"}.`;
      case "resource.spoiled":
        return who === undefined || Kind === undefined ? undefined : `${Kind} at ${who} spoiled.`;
      case "lifecycle.born":
        return named("childId") === undefined || named("gestatingParentId") === undefined
          ? undefined
          : `${named("childId")} was born to ${named("gestatingParentId")}.`;
      case "belief.acted": {
        const doer = named("actorId");
        const did = BELIEF_ACT_OUTCOMES[`${str("act")}:${str("outcome")}`];
        return doer === undefined || who === undefined || did === undefined
          ? undefined
          : `${doer} ${did} ${who}${named("placeId") === undefined ? "" : ` at ${named("placeId")}`}.`;
      }
      case "lifecycle.died":
        return who === undefined ? undefined : `${who} died.`;
      case "lifecycle.conceived":
        return who === undefined || named("childId") === undefined
          ? undefined
          : `${who} conceived ${named("childId")}.`;
      case "object.created": {
        const created = field("object");
        const createdId =
          typeof created === "object" && created !== null && "objectId" in created
            ? created.objectId
            : undefined;
        return typeof createdId === "string" ? `${nameOf(createdId)} appeared.` : undefined;
      }
      default:
        return undefined;
    }
  })();
  return sentence ?? fallback;
}

/** The same sentence, with the name it begins with, if any, written as a sentence's first word. */
function namedSentence(
  type: string,
  payload: object | undefined,
  fallback: string,
  nameOf: ReturnType<typeof awayNames>,
): string {
  const ids: string[] = [];
  const sentence = feedSentence(type, payload, fallback, (id) => {
    ids.push(id);
    return nameOf(id);
  });
  const first = ids.find((id) => sentence.startsWith(nameOf(id)));
  return first === undefined
    ? sentence
    : nameOf(first, true) + sentence.slice(nameOf(first).length);
}

/** A feed miss may have an authored description at the actor's recorded detail level. */
export function embeddingSentence(
  type: string,
  payload: object | undefined,
  fallback: string,
  nameOf: (id: string) => string,
  installed: unknown,
  perception: PerceptionRecordedPayload | null,
): string {
  if (!perception?.perceived || perception.detailLevel === "none")
    return feedSentence(type, payload, fallback, nameOf);
  const { detailLevel, modality, perceived } = perception;
  if (detailLevel === "full") {
    const feed = feedSentence(type, payload, fallback, nameOf);
    if (feed !== fallback) return feed;
  }
  const policy = visitorPolicyOf([installed]);
  return describePerception(
    policy && {
      ...policy,
      entities: policy.entities.filter((item) => !item.group && !item.discoverBy),
    },
    { ...perceived, type, detailLevel, modality },
  );
}

/** A transfer concerns its receiving holder; other events name their actor, object or portal. */
export function concernedObjectId(event: StoredEvent): ObjectId | null {
  const payload = kernelPayloadOf(event);
  const id =
    payload === undefined
      ? undefined
      : event.type.startsWith("surface.") && "actorId" in payload
        ? payload.actorId
        : event.type === "trade.settled" && "actorId" in payload
          ? payload.actorId
          : event.type === "lifecycle.born" && "childId" in payload
            ? payload.childId
            : event.type === "object.created" &&
                "object" in payload &&
                typeof payload.object === "object" &&
                payload.object !== null &&
                "objectId" in payload.object
              ? payload.object.objectId
              : "objectId" in payload
                ? payload.objectId
                : "toObjectId" in payload
                  ? payload.toObjectId
                  : "portalId" in payload
                    ? payload.portalId
                    : undefined;
  return typeof id === "string" ? decodeOpaqueId(id, "ObjectId") : null;
}

/**
 * The canonical clock and the recent material feed of one observed space, derived on read from
 * PostgreSQL under the scene's authority. Nothing is stored or cached.
 */
export class PostgreSqlWorldStatusReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  ) {}

  async read(scope: BrowserScope, context: TrustedExecutionContext): Promise<WorldStatus> {
    const { stored, clock, time, dayLength, feed } = await this.rankedFeed(
      scope,
      () => this.observed(scope, context),
      (history, authorization, partition, stored, _dayLength, shown) =>
        history.readTypes(
          authorization,
          partition,
          stored.coveredHeadSequence + 1n,
          WORLD_FEED_EVENT_TYPES,
          100,
          shown,
        ),
    );
    // The developer's mode of the space (0085), shown to every observer when it is not active.
    const mode = await worldMode(this.client, scope);
    return {
      version: 1,
      privacyClass: "public_scene",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      spaceId: scope.spaceId,
      revision: stored.revision.toString(),
      clock: {
        simulationTime: time.toString(),
        runState: clockRunsOnItsOwn(clock) ? "running" : "paused",
        speed: clock.simulationMillisecondsPerWallMillisecond,
        ...(placeSpeedPercent(clock) === 100
          ? {}
          : { placeSpeedPercent: placeSpeedPercent(clock) }),
        dayLengthMs: dayLength === undefined ? null : dayLength.toString(),
        day: dayLength === undefined ? null : (time / dayLength + 1n).toString(),
        timeOfDayMs: dayLength === undefined ? null : (time % dayLength).toString(),
      },
      feed,
      ...(mode.mode === "active" ? {} : { mode }),
    };
  }

  /**
   * One past or current in-world day's material feed, ranked as the live status ranks it. A world
   * without a day length, or a day not yet reached, is refused rather than answered empty.
   */
  async readDay(
    scope: BrowserScope,
    day: bigint,
    context: TrustedExecutionContext,
  ): Promise<WorldDayFeed> {
    const { stored, dayLength, feed } = await this.rankedFeed(
      scope,
      () => this.observed(scope, context),
      (history, authorization, partition, stored, dayLength, shown, time) => {
        if (dayLength === undefined) throw new DayFeedRefusedError("no_day_length");
        if (day > time / dayLength + 1n) throw new DayFeedRefusedError("day_not_reached");
        return history.readWindow(
          authorization,
          partition,
          stored.coveredHeadSequence,
          (day - 1n) * dayLength,
          day * dayLength,
          WORLD_FEED_EVENT_TYPES,
          100,
          shown,
        );
      },
    );
    return {
      version: 1,
      privacyClass: "public_scene",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      spaceId: scope.spaceId,
      revision: stored.revision.toString(),
      day: day.toString(),
      dayLengthMs: (dayLength as bigint).toString(),
      feed,
    };
  }

  /**
   * A finished in-world day's ranked public feed, read under the world's own system principal so
   * it is the same for every visitor; with the ids each item's sentences named, each shown event's
   * own sentence and cause, and the visitor policy. Sentences name an entity the visitor policy
   * keeps from visitors (one discovered by touch or listen, or a group's member) as "something" or
   * its group's name, never by its label or id. A day not yet finished, or a world without days, is
   * refused.
   */
  async readFinishedDay(scope: BrowserScope, day: bigint) {
    const authorization = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    const { dayLength, feed, named, events, policy } = await this.rankedFeed(
      scope,
      async () => {
        if (!(await this.reader.isReady(authorization, scope)))
          throw new JournalRouteNotFoundError(scope.spaceId);
        return { stored: await this.reader.hydrate(authorization, scope), authorization };
      },
      (history, authorization, partition, stored, dayLength, shown, time) => {
        if (dayLength === undefined) throw new DayFeedRefusedError("no_day_length");
        if (day * dayLength > time)
          throw new DayFeedRefusedError("day_not_finished", time / dayLength + 1n);
        return history.readWindow(
          authorization,
          partition,
          stored.coveredHeadSequence,
          (day - 1n) * dayLength,
          day * dayLength,
          WORLD_FEED_EVENT_TYPES,
          100,
          shown,
        );
      },
      true,
    );
    return { day, dayLengthMs: dayLength as bigint, feed, named, events, policy };
  }

  private observed(scope: BrowserScope, context: TrustedExecutionContext) {
    return new PostgreSqlLivingSceneReader(this.reader).hydrateObserved(scope, context);
  }

  private async rankedFeed(
    scope: BrowserScope,
    authorize: () => Promise<{
      stored: HydratedWorldOwner;
      authorization: RuntimeAuthorizationContext;
    }>,
    fetch: (
      history: PostgreSqlObjectHistoryReader,
      authorization: RuntimeAuthorizationContext,
      partition: PartitionScope,
      stored: HydratedWorldOwner,
      dayLength: bigint | undefined,
      shown: (event: StoredEvent) => boolean,
      time: bigint,
    ) => Promise<readonly StoredEvent[]>,
    published = false,
  ) {
    const owner = new PostgreSqlCommandOwner(this.client, undefined, undefined, this.reader);
    const { stored, authorization } = await authorize();
    const clock = stored.clockPolicy;
    if (clock === undefined) throw new PartitionStateIntegrityError("malformed-document");
    const { policy } = await owner.behavior(authorization, scope);
    const time = stored.document.state.simulationTime;
    const dayLength = policy.environment?.dayLengthMs;
    // Sentences name entities exactly as the scene labels them; an entity outside it by its id.
    const labels = new Map(
      livingSceneOf(scope, stored.document.state).entities.map((entity) => [
        entity.objectId as string,
        entity.presentation.label,
      ]),
    );
    // The ids each event's sentence named, so an item can carry names for them.
    const namedBy = new Map<string, string[]>();
    // What a published sentence says instead of an entity visitors may not know by name.
    const hidden = new Map<string, string>();
    const namingFor =
      (eventId: string) =>
      (objectId: string): string => {
        const ids = namedBy.get(eventId) ?? [];
        ids.push(objectId);
        namedBy.set(eventId, ids);
        return hidden.get(objectId) ?? labels.get(objectId) ?? objectId;
      };
    // The feed is the newest 100 shown material events in the bounded scan below the covered head,
    // so routine events of many busy actors, and weather integrations that moved no water, cannot
    // crowd them out: the read continues past every refused event. Privacy-hidden ones are absent.
    const shown = (event: StoredEvent): boolean => {
      if (
        worldEventFeedCategory(event.type) === undefined ||
        !isSharedSceneEligible(event.privacyClass)
      )
        return false;
      const payload = kernelPayloadOf(event);
      return !(
        event.type === "resource.weather-integrated" &&
        payload !== undefined &&
        "collected" in payload &&
        "evaporated" in payload &&
        payload.collected === 0 &&
        payload.evaporated === 0
      );
    };
    const cut = await this.branches?.readHistoryCut(authorization, scope);
    const recent = await fetch(
      new PostgreSqlObjectHistoryReader(this.client, cut),
      authorization,
      { tenantId: scope.tenantId, timelineId: scope.timelineId, partitionId: stored.partitionId },
      stored,
      dayLength,
      shown,
      time,
    );
    const policies = (await this.reader.installedResources(authorization, scope, "policies"))
      .resources;
    const visitors = published
      ? visitorPolicyOf(
          policies
            .filter((r) => r.kind === "policies")
            .map((r) => decodeResource(r.content, r.path)),
        )
      : undefined;
    // Undiscovered entities stay unknown; a group's members show as the group (visitor-senses.md).
    for (const entity of visitors?.entities ?? [])
      if (entity.discoverBy) hidden.set(entity.id, "something");
      else if (entity.group) hidden.set(entity.id, entity.group);
    // Each shown event's own sentence and recorded cause, for a published citation.
    const events = new Map<
      string,
      { readonly category: string; readonly text: string; readonly cause: string | undefined }
    >();
    const materiality = installedMaterialityPolicy(policies);
    const ranked = rankMaterialFeed(
      recent.flatMap((event) => {
        const category = worldEventFeedCategory(event.type);
        if (category === undefined) return [];
        const sentence = feedSentence(
          event.type,
          kernelPayloadOf(event),
          FEED_FALLBACKS[category],
          namingFor(event.eventId),
        );
        const text = /^something\b/.test(sentence) ? `S${sentence.slice(1)}` : sentence;
        events.set(event.eventId, { category, text, cause: event.causationId });
        return [
          {
            eventId: event.eventId,
            position: event.partitionSequence,
            simTimeMs: event.simulationTime,
            category,
            eventType: event.type,
            objectId: concernedObjectId(event),
            text,
            signals: {
              semanticImportance: 1,
              lifecycle: category === "lifecycle" ? 1 : 0,
              safety: category === "wellbeing" ? 1 : 0,
              consequence:
                category === "resource" || category === "growth" || category === "lifecycle"
                  ? 1
                  : 0,
              currentInterest: event.simulationTime === time ? 1 : 0,
            },
          },
        ];
      }),
      materiality,
    );
    const feed: WorldFeedItem[] = ranked.map((item) => ({
      id: item.id,
      simTimeMs: item.simTimeMs as WorldFeedItem["simTimeMs"],
      kind: "material",
      text: [...new Set(item.texts)].join(" "),
      sourceEventIds: item.sourceEventIds,
      category: item.category,
      objectId: item.objectId,
    }));
    const named: ReadonlyMap<string, readonly string[]> = new Map(
      ranked.map((item) => [
        item.id,
        [...new Set(item.sourceEventIds.flatMap((id) => namedBy.get(id) ?? []))],
      ]),
    );
    return { stored, clock, time, dayLength, feed, named, events, policy: visitors };
  }
}

/**
 * A day feed the world cannot answer: no day length in its pack, or a day not yet reached (or, for
 * an edition, not yet finished; `currentDay` is then the world's day).
 */
export class DayFeedRefusedError extends Error {
  constructor(
    readonly code: "day_not_reached" | "day_not_finished" | "no_day_length",
    readonly currentDay?: bigint,
  ) {
    super(code);
  }
}

/** A choice made on a belief, which does not say what the thing is. */
const BELIEF_ACT_CHOICES: Readonly<Record<string, string>> = {
  "look-for": "chose to look for something",
  "take-thing": "chose to fetch something",
  "put-thing": "chose to put something down",
};

const BELIEF_ACT_OUTCOMES: Readonly<Record<string, string>> = {
  "look-for:found": "looked for and found",
  "look-for:missing": "looked for and did not find",
  "take-thing:taken": "took",
  "take-thing:missing": "went to take and did not find",
  "take-thing:refused": "could not take",
  "put-thing:put": "put down",
  "put-thing:missing": "no longer had",
  "put-thing:refused": "could not put down",
};

const SOCIAL_SUMMARY_SENTENCES: Readonly<Record<string, string>> = {
  "relationship.authored": "A relationship was authored.",
  "social.waited": "An actor chose to wait.",
  "social.refused": "A social invitation was refused.",
  "social.lead-offered": "A social lead was offered.",
  "social.lead-followed": "A social lead was followed.",
  "social.demonstrated": "A demonstration was made.",
  "social.taught": "Teaching occurred.",
  "social.told": "An actor shared testimony.",
};

const PROMISE_STATUS: Readonly<Record<string, string>> = {
  "social.promised": "pending",
  "social.promise-kept": "kept",
  "social.promise-broken": "broken",
  "social.promise-expired": "expired",
};

/** World-wide settled interval; all prose is derived from the cited public source payloads. */
export class PostgreSqlAwaySummaryReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly artifacts?: ArtifactStore,
    private readonly memberships?: WorldAuthorizationPort,
  ) {}

  async read(
    scope: BrowserScope,
    context: TrustedExecutionContext,
    readThroughEventId?: EventId,
    afterEventId?: EventId,
  ): Promise<WorldAwaySummary> {
    const { authorization, stored } = await new PostgreSqlLivingSceneReader(
      this.reader,
    ).hydrateObserved(scope, context);
    const cursors = new PostgreSqlFeedCursors(this.client);
    const cursor = await cursors.readCheckpoint(authorization, scope.worldId, scope.timelineId);
    const journal = new PostgreSqlSummaryEvents(this.client);
    const unreadCheckpoint = async (eventId: EventId) => {
      const checkpoint = await journal.checkpointForEvent(
        authorization,
        scope.worldId,
        scope.timelineId,
        eventId,
      );
      if (
        checkpoint === null ||
        checkpoint.transactionId < cursor.transactionId ||
        (checkpoint.transactionId === cursor.transactionId &&
          checkpoint.journalPosition <= cursor.journalPosition)
      )
        throw new AuthorizationRefusedError("summary event is not unread and authorized");
      return checkpoint;
    };
    const continuation =
      afterEventId === undefined ? undefined : await unreadCheckpoint(afterEventId);
    const acknowledged =
      readThroughEventId === undefined ? undefined : await unreadCheckpoint(readThroughEventId);
    const rows = await journal.read(
      authorization,
      scope.worldId,
      scope.timelineId,
      continuation ?? cursor,
    );
    let fromTime = cursor.simulationTime;
    let toTime = cursor.simulationTime;
    let acknowledgedTime =
      acknowledged !== undefined && acknowledged.simulationTime > cursor.simulationTime
        ? acknowledged.simulationTime
        : cursor.simulationTime;
    for (const row of rows) {
      if (row.event.simulationTime < fromTime) fromTime = row.event.simulationTime;
      if (row.event.simulationTime > toTime) toTime = row.event.simulationTime;
      if (
        acknowledged !== undefined &&
        (row.checkpoint.transactionId < acknowledged.transactionId ||
          (row.checkpoint.transactionId === acknowledged.transactionId &&
            row.checkpoint.journalPosition <= acknowledged.journalPosition)) &&
        row.event.simulationTime > acknowledgedTime
      )
        acknowledgedTime = row.event.simulationTime;
    }
    const installed = await this.reader.installedResources(authorization, scope, "policies");
    const materiality = installedMaterialityPolicy(installed.resources);
    const visitorPolicy = visitorPolicyOf(
      installed.resources
        .filter((r) => r.kind === "policies")
        .map((r) => decodeResource(r.content, r.path)),
    );
    const nameOf = awayNames(visitorPolicy, stored.document.state);
    const visitors = await awayVisitors(
      this.client,
      authorization,
      scope,
      rows,
      installed,
      this.artifacts,
      context,
      this.memberships,
      visitorPolicy,
    );
    const sources = new Map(
      rows.map(({ event, spaceId }) => [
        event.eventId,
        {
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          spaceId,
          eventId: event.eventId,
        },
      ]),
    );
    // A creation and its outcome may straddle a cursor. Never cite outside this page.
    const creations = new Map<string, EventId>();
    const settled = new Set<EventId>();
    const citations = new Map<EventId, EventId[]>();
    for (const { event } of rows) {
      if (event.type === "social.promised") creations.set(event.eventId, event.eventId);
      else if (PROMISE_STATUS[event.type] && event.causationId !== undefined) {
        const creation = creations.get(event.causationId);
        if (creation !== undefined) {
          settled.add(creation);
          citations.set(event.eventId, [event.eventId, creation]);
        }
      }
    }
    const ranked = rankMaterialFeed(
      rows.flatMap(({ event, checkpoint }) => {
        if (settled.has(event.eventId)) return [];
        const status = PROMISE_STATUS[event.type];
        const needsAttention = status !== undefined && status !== "kept";
        let social = SOCIAL_SUMMARY_SENTENCES[event.type];
        const visitor = visitors.get(event.eventId);
        const category =
          visitor?.category ??
          worldEventFeedCategory(event.type) ??
          (social === undefined && status === undefined ? undefined : "routine");
        if (category === undefined) return [];
        const payload = kernelPayloadOf(event);
        if (status !== undefined) {
          validateWorldPromise(payload, 0);
          const { task } = payload;
          social = task
            ? `Promise ${status} by ${nameOf(payload.promisorId)} to go to ${nameOf(task.spaceId)} (due ${payload.deadline} ms).`
            : `${needsAttention ? "Needs attention. " : ""}Promise ${status} from ${nameOf(payload.promisorId)} to ${nameOf(payload.recipientId)} (due ${payload.deadline} ms): ${payload.text}`;
        }
        if (
          event.type === "resource.weather-integrated" &&
          payload &&
          "collected" in payload &&
          "evaporated" in payload &&
          payload.collected === 0 &&
          payload.evaporated === 0
        )
          return [];
        return [
          {
            eventId: event.eventId,
            position: checkpoint.journalPosition,
            simTimeMs: event.simulationTime,
            category,
            eventType: event.type,
            objectId: concernedObjectId(event),
            ...(visitor?.visitorMovement ? { visitorMovement: visitor.visitorMovement } : {}),
            text:
              visitor?.text ??
              social ??
              namedSentence(event.type, payload, FEED_FALLBACKS[category], nameOf),
            signals: {
              semanticImportance: 1,
              unresolvedPromises: needsAttention ? 1 : 0,
              lifecycle: category === "lifecycle" ? 1 : 0,
              safety: category === "wellbeing" ? 1 : 0,
              consequence:
                category === "resource" || category === "growth" || category === "lifecycle"
                  ? 1
                  : 0,
              currentInterest: event.simulationTime === toTime ? 1 : 0,
            },
          },
        ];
      }),
      materiality,
    );
    // Recheck every contributing scope together after the policy and projection work.
    if (
      !(await journal.observable(authorization, scope.worldId, scope.timelineId, [
        ...new Set([
          scope.spaceId,
          ...rows.map((row) => row.spaceId),
          ...(continuation === undefined ? [] : [continuation.spaceId]),
          ...(acknowledged === undefined ? [] : [acknowledged.spaceId]),
        ]),
      ]))
    )
      throw new AuthorizationRefusedError("summary authority changed");
    if (acknowledged !== undefined)
      await cursors.advanceCheckpoint(
        authorization,
        scope.worldId,
        scope.timelineId,
        acknowledged,
        acknowledgedTime,
      );
    return {
      ...scope,
      version: 1,
      privacyClass: "public_scene",
      label: "Summary of events",
      method: "deterministic-grouping",
      fromSimulationTime: fromTime.toString(),
      toSimulationTime: toTime.toString(),
      readThroughEventId: rows.at(-1)?.event.eventId ?? null,
      ...(rows.length === 100 ? { nextAfterEventId: rows.at(-1)!.event.eventId } : {}),
      items: ranked.map((item) => {
        const sourceEventIds = citations.get(item.id) ?? item.sourceEventIds;
        return {
          id: item.id,
          simTimeMs: item.simTimeMs as WorldStatus["feed"][number]["simTimeMs"],
          kind: "material",
          text: [...new Set(item.texts)].join(" "),
          category: item.category,
          objectId: item.objectId,
          sourceEventIds,
          sources: sourceEventIds.map((id) => sources.get(id)!),
        };
      }),
    };
  }
}

/**
 * The principal's observable scopes, labelled. No canonical record names a world or a space, so
 * each label is its identifier, as in the scene hierarchy.
 */
export async function readWorldDirectory(
  client: PostgreSqlClient,
  principalId: PrincipalId,
): Promise<WorldDirectory> {
  const scopes = await new PostgreSqlWorldDirectoryReader(client).observableScopes(principalId);
  return {
    version: 1,
    entries: scopes.map((scope) => ({
      ...scope,
      worldLabel: scope.worldId,
      spaceLabel: scope.spaceId,
    })),
  };
}

/** The scope's arrival readiness for the principal; undefined when the principal may not observe it. */
export function readWorldReadiness(
  client: PostgreSqlClient,
  principalId: PrincipalId,
  scope: BrowserScope,
) {
  return new PostgreSqlWorldDirectoryReader(client).readiness(principalId, scope);
}

/** The same public physical fields are used by HTTP observation and the scene stream. */
export function livingSceneOf(scope: BrowserScope, state: WorldState): LivingScene {
  const entities = state.entities.filter((entity) => entity.spaceId === scope.spaceId);
  // Include only referenced frames and their ancestors. Iteration is bounded by this snapshot.
  const needed = new Set(entities.map((entity) => entity.pose.frameId));
  const framesById = new Map(state.spatialFrames.map((frame) => [frame.frameId, frame]));
  for (const id of needed) {
    const parent = framesById.get(id)?.parentFrameId;
    if (parent !== undefined) needed.add(parent);
  }
  const frames: LivingSpatialFrame[] = state.spatialFrames
    .filter((frame) => needed.has(frame.frameId))
    .map((frame) => ({
      frameId: frame.frameId,
      version: frame.version,
      dimensions: frame.dimensions,
      unit: { name: frame.unit.name, fractionalDigits: frame.unit.fractionalDigits },
      axes: {
        axes: frame.axes.axes.map((axis) => ({
          name: axis.name,
          positiveDirection: axis.positiveDirection,
        })),
      },
      origin: frame.origin.map(String),
      gravity: { kind: "constant-vector", vector: frame.gravity.vector.map(String) },
      ...(frame.parentFrameId === undefined ? {} : { parentFrameId: frame.parentFrameId }),
      ...(frame.parentTransform === undefined
        ? {}
        : {
            parentTransform: {
              version: frame.parentTransform.version,
              translation: frame.parentTransform.translation.map(String),
              basis: frame.parentTransform.basis.map((row) => row.map(String)),
            },
          }),
    }));
  return {
    version: 1,
    privacyClass: "public_scene",
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    spaceId: scope.spaceId,
    revision: state.revision.toString(),
    simulationTime: state.simulationTime.toString(),
    weather: { rainIntensity: state.weather.rainIntensity },
    frames,
    entities: entities.map((entity) => ({
      objectId: entity.objectId,
      archetypeId: entity.archetypeId,
      pose: {
        frameId: entity.pose.frameId,
        frameVersion: entity.pose.frameVersion,
        coordinates: entity.pose.coordinates.map(String),
      },
      ...(entity.physics === undefined ? {} : { physics: livingPhysics(entity.physics) }),
      presentation: { kind: "placeholder", label: entity.objectId },
    })),
  };
}

/** These events retain public entity/frame identities; replacement fields can safely backfill. */
const SCENE_BACKFILL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "time.advanced",
  "needs.changed",
  "weather.changed",
  "routine.selected",
  "environment.phase-changed",
  "weather.transitioned",
  "exposure.threshold-crossed",
  "wellbeing.integrated",
  "needs.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "needs.relieved",
  "growth.stage-changed",
  "growth.integrated",
  "location.changed",
  "movement.started",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
  "movement.interrupted",
  "movement.replanned",
  "movement.completed",
  "portal.opened",
  "portal.closed",
  "resource.offered",
  "resource.consumed",
  "resource.transferred",
  "resource.boundary-exchanged",
  "resource.purchase-granted",
  "resource.purchase-refunded",
  "resource.spoiled",
  "resource.weather-integrated",
]);

/**
 * Every anchor-graph edge in a frame the scene projects at its version, in graph then edge order,
 * as its two anchors' coordinates: where the world's paths run, which a client may draw on.
 */
export function sceneRoutes(
  state: Pick<WorldState, "anchorGraphs">,
  frames: readonly LivingSpatialFrame[],
): SceneRoute[] {
  const shown = new Set(frames.map((frame) => `${frame.frameId}@${frame.version}`));
  return (state.anchorGraphs ?? []).flatMap((graph) => {
    if (!shown.has(`${graph.frameId}@${graph.frameVersion}`)) return [];
    const anchors = new Map(graph.anchors.map((anchor) => [anchor.anchorId, anchor]));
    return graph.edges.flatMap((edge) => {
      const from = anchors.get(edge.from);
      const to = anchors.get(edge.to);
      return from === undefined || to === undefined
        ? []
        : [
            {
              frameId: graph.frameId,
              frameVersion: graph.frameVersion,
              from: from.coordinates.map(String),
              to: to.coordinates.map(String),
            },
          ];
    });
  });
}

/** Whether `entity` stands on `target`'s pose: where a seek's movement ends on arrival. */
function atTarget(entity: WorldEntity, target: WorldEntity | undefined): boolean {
  if (target === undefined) return false;
  const [here, there] = [entity.pose, target.pose];
  return (
    here.frameId === there.frameId &&
    here.frameVersion === there.frameVersion &&
    here.coordinates.length === there.coordinates.length &&
    here.coordinates.every((value, axis) => value === there.coordinates[axis])
  );
}

/**
 * Each projected actor's committed activity, in entity order: its selected action's kind and
 * whether it stands at that action's target. The target may be unprojected; only the fact is told.
 */
export function sceneActivities(
  entities: readonly WorldEntity[],
  projected: ReadonlySet<ObjectId>,
): SceneActivity[] {
  const byId = new Map(entities.map((entity) => [entity.objectId, entity]));
  return entities.flatMap((entity) => {
    const action = entity.selectedAction;
    if (action === undefined || !projected.has(entity.objectId)) return [];
    if (
      action.words &&
      (entity.movement?.status === "active" ||
        (action.targetObjectId && !projected.has(action.targetObjectId)))
    )
      return [];
    const target =
      action.targetObjectId === undefined ? undefined : byId.get(action.targetObjectId);
    return [
      {
        objectId: entity.objectId,
        action: action.kind,
        ...(action.words && { words: action.words }),
        ...(atTarget(entity, target) ? { atTarget: true as const } : {}),
      },
    ];
  });
}

/**
 * The scene projection of `state` for one audience decision: shared by the live scene stream and
 * a flashback's replayed frames (issue 273), so both draw a state by the same rules. `stored`
 * supplies the installed pack and routing; `feedCursor` is the public feed position
 * `state` covers.
 */
export function sceneProjectionOf(
  stored: Pick<HydratedWorldOwner, "packId" | "packVersion">,
  state: WorldState,
  scene: LivingScene,
  decision: SceneAudienceDecision,
  feedCursor: bigint,
  /** The installed behaviour policy; needed for surface settlement and the pack clock. */
  policy?: WorldBehaviorPolicy,
): SceneProjection {
  const projected = new Set(scene.entities.map((entity) => entity.objectId));
  const privateCognition = privateCognitionOf(state, decision, projected);
  // Each projected entity's committed movement record, so the scene walks the moves it carried.
  const movements = state.entities.flatMap(({ objectId, movement }) =>
    movement === undefined || !projected.has(objectId)
      ? []
      : [
          {
            objectId,
            status: movement.status,
            startedAt: movement.segment.startTime,
            waypoints: movement.segment.waypoints.map((point) => point.map(String)),
            unitsPerSecond: movement.segment.speed.unitsPerSecond.toString(),
            destination: movement.segment.waypoints.at(-1)!.map(String),
            ...(movement.endedAt === undefined ? {} : { endedAt: movement.endedAt }),
          },
        ],
  );
  const routes = sceneRoutes(state, scene.frames);
  const activities = sceneActivities(state.entities, projected);
  const surfaces = sceneSurfaces(policy, state, scene.frames, projected);
  return decodeSceneProjection({
    tenantId: scene.tenantId,
    worldId: scene.worldId,
    timelineId: scene.timelineId,
    spaceId: scene.spaceId,
    privacyClass: scene.privacyClass,
    compatibility: {
      projectionVersion: SCENE_PROJECTION_VERSION,
      clientVersion: SCENE_CLIENT_VERSION,
    },
    revision: BigInt(scene.revision),
    simulationTime: BigInt(scene.simulationTime),
    weather: sceneWeather(state, policy),
    hierarchy: sceneHierarchyOf(scene.spaceId, state),
    frames: scene.frames,
    entities: scene.entities,
    interactions: interactionsOf(
      state,
      projected,
      decision.descriptor.actions ?? { talk: false, influence: false },
    ),
    feedCursor: feedCursor.toString(),
    audienceHash: decision.hash,
    ...(privateCognition === undefined ? {} : { privateCognition }),
    ...(stored.packId === undefined || stored.packVersion === undefined
      ? {}
      : { pack: { id: stored.packId, version: stored.packVersion } }),
    ...(routes.length === 0 ? {} : { routes }),
    ...(movements.length === 0 ? {} : { movements }),
    ...(activities.length === 0 ? {} : { activities }),
    ...(surfaces === undefined ? {} : { surfaces }),
  });
}

/** Request-owned PostgreSQL recovery; no patch cache or additional durable projection. */
export class PostgreSqlSceneStreamReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
  ) {}

  async read(
    attachment: SceneConnectionView,
    fromRevision: bigint | null,
    context: TrustedExecutionContext,
    facts: SceneAuthorityFacts,
  ): Promise<SceneReadResult> {
    if (attachment.principalId !== context.principalId)
      throw new AuthorizationRefusedError("scene principal refused");
    const { scene, stored, authorization, sensory } = await new PostgreSqlLivingSceneReader(
      this.reader,
    ).observeCanonical(attachment.audience, context);
    // Decided before serialization: the projection holds only what this audience allows.
    const audience = decideSceneAudience(stored.document.state, attachment.audience, facts);
    // Discovery and light can change visibility without changing the physical revision.
    const decision = sensory
      ? {
          ...audience,
          hash: sha256Hex(
            canonicalBytes([audience.hash, scene.entities.map((entity) => entity.objectId)]),
          ),
        }
      : audience;
    const audienceHash = decision.hash;
    // The state was read under the scene's public ceiling (the trusted context's). An audience
    // allowed private cognition gets the partition's private record, read under the categories the
    // decision granted from the principal's current stored ceiling, so row-level security decides.
    const state = decision.descriptor.privacyCategories.includes("private_cognition")
      ? joinPartitionCognition(
          stored.document.state,
          await this.reader.cognition(
            {
              tenantId: context.tenantId,
              principalId: context.principalId,
              privacyCeiling: {
                version: 1,
                allowedCategories: decision.descriptor.privacyCategories,
              },
            },
            attachment.audience,
            stored.partitionId,
          ),
        )
      : stored.document.state;
    const policy =
      state.surfaces !== undefined || state.environment !== undefined
        ? await scenePolicy(this.reader, authorization, attachment.audience)
        : undefined;
    const positions =
      state.games &&
      (await scenePositions(
        this.client,
        authorization,
        { ...attachment.audience, partitionId: stored.partitionId },
        stored.coveredHeadSequence,
      ));
    const projection = sceneProjectionOf(
      stored,
      sensory ? sensoryState(state, sensory) : state,
      scene,
      decision,
      positions?.visible(stored.coveredHeadSequence) ?? stored.coveredHeadSequence,
      policy,
    );
    const snapshot = {
      ...(sensory && { sensory: true as const }),
      projection,
      patch: null,
      authorityEpoch: stored.routingEpoch,
      decision,
      stored,
    };
    if (
      sensory ||
      // A hidden edit cannot decide whether a reconnect gets a patch or a snapshot.
      state.games?.open.some((game) => game.turn?.waits) ||
      fromRevision === null ||
      fromRevision < 0n ||
      fromRevision >= projection.revision
    )
      return snapshot;
    const count = projection.revision - fromRevision;
    // Engineering decision: reuse issue 651's 64-item due-work input window (DUE_WORK_ADVANCE_BUDGET
    // was 64 until issue 931 lowered it to 16) as a conservative event recovery count. Larger lag uses
    // a snapshot, bounding indexed reads without imposing a durable retention cutoff or claiming a
    // measured network capacity.
    if (count > 64n) return snapshot;
    const fromSequence = stored.coveredHeadSequence - count + 1n;
    if (fromSequence < 1n) return snapshot;
    let events: StoredEvent[];
    try {
      events = await new JournalRangeReader(
        new PostgreSqlJournalRangeSource(this.client, authorization),
        JOURNAL_EVENT_REGISTRY,
      ).readPartition(
        {
          tenantId: scene.tenantId,
          timelineId: scene.timelineId,
          partitionId: stored.partitionId,
        },
        { from: fromSequence, to: stored.coveredHeadSequence },
      );
    } catch (error) {
      if (error instanceof JournalReadIntegrityError && error.reason === "sequence-gap")
        return snapshot;
      throw error;
    }
    // Replacement upserts cannot remove old topology. Unknown or topology-changing history
    // therefore requires a snapshot rather than guessing what that connection previously saw.
    if (
      BigInt(events.length) !== count ||
      events.some((event) => !SCENE_BACKFILL_EVENT_TYPES.has(event.type))
    )
      return snapshot;
    return {
      ...snapshot,
      patch: decodeScenePatch({
        fromRevision,
        toRevision: projection.revision,
        operations: scenePatchOperations(projection),
        sourceEventIds: events.map((event) => event.eventId),
        audienceHash,
      }),
    };
  }
}

/**
 * Request-owned decision of one viewed-space change. It reads canonical state and writes nothing;
 * a refusal never names the destination it refused. `authorize` authenticates a scope for the
 * observe grant and rejects with `AuthorizationRefusedError`; the request's own scope is asked first
 * and the target's only for another authority space. Null means success without a selection.
 */
export class PostgreSqlViewedSpaceReader {
  constructor(
    client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
  ) {}

  async change(
    request: ChangeViewedSpace,
    authorize: (scope: BrowserScope) => Promise<TrustedExecutionContext>,
  ): Promise<FollowDisposition | null> {
    const refused = (disposition: "permission_denied" | "unavailable"): FollowDisposition => ({
      requestId: request.requestId,
      disposition,
      selectedEntityId: null,
    });
    const reader = new PostgreSqlLivingSceneReader(this.reader);
    try {
      const context = await authorize(request.scope);
      const current = await reader.observeCanonical(request.scope, context);
      const nested = isNestedTarget(request, current.stored.document.state);
      const scope = connectionScopeOf(request, current.stored.document.state);
      const target = nested
        ? current
        : await reader.observeCanonical(scope, await authorize(scope));
      return followDispositionOf({
        request,
        scope,
        state: target.stored.document.state,
        ...(nested ? {} : { currentState: current.stored.document.state }),
        categories: PRIVACY_CATEGORIES.filter((category) =>
          context.privacyCeiling.allowedCategories.includes(category),
        ),
      });
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) return refused("permission_denied");
      if (error instanceof JournalRouteNotFoundError) return refused("unavailable");
      throw error;
    }
  }
}

/** A selection may disappear or a continuation may cease to identify the current revision. */
export class EntitySelectionUnavailableError extends Error {}

function assertSelection(input: EntitySelectionRequest, context: TrustedExecutionContext) {
  assertWorldCommandContext(context, input, OBSERVE_GRANT);
  if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
    throw new AuthorizationRefusedError("public scene refused");
}

function selectedEntity(
  input: EntitySelectionRequest,
  context: TrustedExecutionContext,
  guestRoom: boolean,
  state: WorldState,
) {
  // Membership authorizes the place. Only the guest's body locates the conversation.
  const { principalId, worldMembershipId, personaId } = context;
  const room = !guestRoom
    ? input.spaceId
    : personaId && worldMembershipId
      ? visitorStanding(visitorsOf(state), { principalId, worldMembershipId, personaId }).anchor
      : null;
  const entity = state.entities.find(
    (candidate) => candidate.objectId === input.objectId && candidate.spaceId === room,
  );
  if (
    entity === undefined ||
    (input.cursor !== undefined && input.cursor.observedRevision !== state.revision.toString())
  )
    throw new EntitySelectionUnavailableError();
  return entity;
}

/** A conversation needs the resident's voice and life, without the inspector's action history. */
export async function addressedResident(
  input: EntitySelectionRequest,
  context: TrustedExecutionContext,
  guestRoom: boolean,
  kept: KeptLooks,
) {
  assertSelection(input, context);
  const { principalId, personaId, worldMembershipId } = context;
  const door = playDestination(input, principalId);
  const prepared = door?.preparation;
  if (
    !personaId ||
    !worldMembershipId ||
    door?.player !== principalId ||
    !prepared?.tenantMember ||
    !prepared.place ||
    !prepared.installation
  )
    return;
  const { place, installation } = prepared;
  const glance = kept.glance(input, { principalId, personaId, worldMembershipId }, () => ({
    personas: [personaId],
  }));
  if (
    !glance?.document ||
    glance.heldForAct ||
    glance.revision !== place.revision ||
    glance.packContentHash !== installation.contentHash ||
    glance.fence?.partitionId !== place.partitionId ||
    glance.fence.streamId !== place.streamId ||
    glance.fence.routingEpoch !== place.routingEpoch ||
    (door.clock && glance.fence.ownerGeneration !== door.clock.generation) ||
    !(await kept.committed(glance))
  )
    return;
  const entity = selectedEntity(input, context, guestRoom, glance.document.state);
  return {
    lifecycle: entity.lifecycle?.status ?? null,
    ...(entity.conversationMode !== undefined && { conversationMode: entity.conversationMode }),
  };
}

/** Request-owned selected state, earned view and bounded authorized action windows. */
export class PostgreSqlEntitySelectionReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  ) {}

  async select(
    input: EntitySelectionRequest,
    context: TrustedExecutionContext,
    wallTime: bigint,
    guestRoom = false,
  ): Promise<EntitySelection> {
    assertSelection(input, context);
    const authorization = {
      tenantId: context.tenantId,
      principalId: context.principalId,
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    const owner = new PostgreSqlCommandOwner(this.client, undefined, undefined, this.reader);
    if (!(await owner.reader.isReady(authorization, input)))
      throw new EntitySelectionUnavailableError();
    const stored = await owner.inspect(authorization, input, wallTime);
    const state = stored.document.state;
    const entity = selectedEntity(input, context, guestRoom, state);
    const canonicalWellbeing = state.wellbeing?.entries.find(
      (entry) => entry.objectId === input.objectId,
    );
    const canonicalPlant = state.ecology?.plants.find((entry) => entry.objectId === input.objectId);
    const meter = (value: typeof entity.actor, name: string) =>
      value?.meters.find((entry) => entry.name === name) ?? { value: 0, remainder: 0n };
    const needs = (value: typeof entity.actor): SelectionNeeds | null => {
      if (value === undefined) return null;
      const hunger = meter(value, "hunger");
      const wetness = meter(value, "wetness");
      return {
        hunger: hunger.value,
        wetness: wetness.value,
        integratedAt: value.integratedAt.toString(),
        hungerRemainder: hunger.remainder.toString(),
        wetnessRemainder: wetness.remainder.toString(),
      };
    };
    const thirst = meter(entity.actor, "thirst");
    const wellbeing = (value: typeof canonicalWellbeing): SelectionWellbeing | null =>
      value === undefined
        ? null
        : {
            thirst: thirst.value,
            health: value.health,
            comfort: value.comfort,
            integratedAt: value.integratedAt.toString(),
            thirstRemainder: thirst.remainder.toString(),
            healthRemainder: value.healthRemainder.toString(),
          };
    const plant = (value: typeof canonicalPlant): SelectionPlant | null =>
      value === undefined
        ? null
        : {
            stage: value.stage,
            growingMs: value.growingMs.toString(),
            wetness: value.wetness,
            wetnessRemainder: value.wetnessRemainder.toString(),
            integratedAt: value.integratedAt.toString(),
          };
    const earned = stored.earned;
    const currentNeeds =
      earned.needs.find((entry) => entry.objectId === input.objectId)?.needs ?? entity.actor;
    const currentThirst = meter(currentNeeds, "thirst");
    const currentWellbeing =
      earned.wellbeing.find((entry) => entry.objectId === input.objectId) ?? canonicalWellbeing;
    const currentPlant =
      earned.plants.find((entry) => entry.objectId === input.objectId) ?? canonicalPlant;
    const cut = await this.branches?.readHistoryCut(authorization, input);
    const history = await sceneHistoryPage(
      this.client,
      new PostgreSqlObjectHistoryReader(this.client, cut),
      authorization,
      { tenantId: input.tenantId, timelineId: input.timelineId, partitionId: stored.partitionId },
      stored.coveredHeadSequence,
      Boolean(state.games),
      input.cursor?.beforeSequence,
    );
    if (!history) throw new EntitySelectionUnavailableError();
    const actions = history.events.flatMap((event) => {
      const payload = entityHistoryPayloadOf(event);
      if (payload === undefined) return [];
      if (
        event.type === "resource.weather-integrated" &&
        "collected" in payload &&
        "evaporated" in payload &&
        payload.collected === 0 &&
        payload.evaporated === 0
      )
        return [];
      // The entity's own decisions: a decision record about it, or an event of a command it
      // proposed itself (its decision-model or model rung), which may name only other objects.
      const decision =
        (isWorldDecisionEvent(event.type) &&
          "objectId" in payload &&
          payload.objectId === input.objectId) ||
        event.attribution.effectiveActorId === input.objectId;
      const touches =
        decision ||
        ("objectId" in payload && payload.objectId === input.objectId) ||
        ("actorId" in payload && payload.actorId === input.objectId) ||
        ("portalId" in payload && payload.portalId === input.objectId) ||
        ("fromObjectId" in payload && payload.fromObjectId === input.objectId) ||
        ("toObjectId" in payload && payload.toObjectId === input.objectId) ||
        ("containerId" in payload && payload.containerId === input.objectId) ||
        ("fromContainerId" in payload && payload.fromContainerId === input.objectId) ||
        ("toContainerId" in payload && payload.toContainerId === input.objectId) ||
        ("object" in payload &&
          typeof payload.object === "object" &&
          payload.object !== null &&
          "objectId" in payload.object &&
          payload.object.objectId === input.objectId);
      if (!touches) return [];
      return [
        {
          eventId: event.eventId,
          actionId: event.attribution.causalRootActionId,
          commandId: event.commandId,
          type: event.type,
          partitionSequence: history.visible(event.partitionSequence).toString(),
          simulationTime: event.simulationTime.toString(),
          recordedAt: event.recordedAt,
          ...(decision ? { decision: true as const } : {}),
        },
      ];
    });
    return {
      version: 1,
      privacyClass: "public_scene",
      tenantId: input.tenantId,
      worldId: input.worldId,
      timelineId: input.timelineId,
      spaceId: input.spaceId,
      objectId: input.objectId,
      evidence: SELECTION_EVIDENCE,
      grounding: {
        mode:
          entity.actor !== undefined ||
          entity.resource !== undefined ||
          canonicalPlant !== undefined
            ? "reactive"
            : "inspectable",
        groundedRevision: state.revision,
        citations: [
          {
            kind: "state_fact",
            privacyClass: "public_scene",
            objectId: input.objectId,
            path: "entity",
            revision: state.revision,
          },
        ],
        uncertainty: "none",
        sessionScope: {
          scope: {
            tenantId: input.tenantId,
            worldId: input.worldId,
            timelineId: input.timelineId,
            spaceId: input.spaceId,
          },
          sessionId: null,
        },
      },
      revision: state.revision.toString(),
      simulationTime: state.simulationTime.toString(),
      entity: {
        objectId: entity.objectId,
        archetypeId: entity.archetypeId,
        pose: {
          frameId: entity.pose.frameId,
          frameVersion: entity.pose.frameVersion,
          coordinates: entity.pose.coordinates.map(String),
        },
        ...(entity.physics === undefined ? {} : { physics: livingPhysics(entity.physics) }),
        presentation: { kind: "placeholder", label: entity.objectId },
      },
      physical: {
        needs: needs(entity.actor),
        wellbeing: wellbeing(canonicalWellbeing),
        plant: plant(canonicalPlant),
        resource:
          entity.resource === undefined
            ? null
            : publicAmount(
                entity.resource.kind,
                entity.resource.quantity,
                isBuiltInKind(entity.resource.kind)
                  ? undefined
                  : await scenePolicy(this.reader, authorization, input),
              ),
        shelter:
          entity.shelter === undefined ? null : { rainProtection: entity.shelter.rainProtection },
        locationId: entity.locationId ?? null,
        selectedAction:
          entity.selectedAction === undefined
            ? null
            : {
                kind: entity.selectedAction.kind,
                ...(entity.selectedAction.words && { words: entity.selectedAction.words }),
                targetObjectId: entity.selectedAction.targetObjectId ?? null,
              },
        lifecycle: entity.lifecycle?.status ?? null,
        ...(entity.conversationMode === undefined
          ? {}
          : { conversationMode: entity.conversationMode }),
      },
      derived: {
        canonical: false,
        simulationTime: earned.simulationTime.toString(),
        needs: needs(currentNeeds),
        wellbeing:
          currentWellbeing === undefined
            ? null
            : {
                thirst: currentThirst.value,
                health: currentWellbeing.health,
                thirstRemainder: currentThirst.remainder.toString(),
                healthRemainder: currentWellbeing.healthRemainder.toString(),
              },
        plant:
          currentPlant === undefined
            ? null
            : {
                growingMs: currentPlant.growingMs.toString(),
                wetness: currentPlant.wetness,
                wetnessRemainder: currentPlant.wetnessRemainder.toString(),
              },
      },
      history: {
        observedRevision: state.revision.toString(),
        actions,
        beforeSequence: history.beforeSequence?.toString() ?? null,
      },
    };
  }
}
