import { randomUUID } from "node:crypto";
import {
  advanceDueWork,
  allowDecision,
  canonicalBytes,
  createTimelineClockPolicy,
  type DueWorkPorts,
  decodePartitionState,
  decodeWorldContinuation,
  encodeScheduleItem,
  executeWorldCommand,
  isPlaced,
  LivePartition,
  type LockedPartitionState,
  type PartitionStateDocument,
  previewGame,
  RefereePrepared,
  sensesOf,
  type TimelineClockPolicy,
  VISITOR_COMMONS,
  type VisitorOffer,
  visitorsOf,
} from "../../application/src/index.js";
import { stanceLines, stancesOnMessage } from "../../application/src/stances.js";
import type { VisitorWordsMenu } from "../../application/src/visitor/families/attempting.js";
import { executeStanceAnswer } from "../../application/src/world-command/stance-answer.js";
import {
  constructActorAddress,
  decodeActorTargetBinding,
  decodeCommandEnvelope,
  decodeOpaqueId,
  decodePrivacyCeiling,
} from "../../contracts/src/index.js";
import {
  type AssignedStart,
  assignedStartOf,
  GUEST_PLAYER_ROLES,
  gameFactOf,
  isCharacter,
  personaHolder,
  visitorKey,
  type WorldBehaviorPack,
} from "../../domain/src/index.js";
import { knownTo, perceptionPolicyOf, visitorDark } from "../../kernel/src/index.js";
import {
  readableSdkSource,
  readPackDirectory,
  type SdkSource,
} from "../../simulator/cli/pack-source.js";
import { packPorts, ports } from "../../simulator/cli/ports.js";
import {
  behaviorPackOf,
  type SeedGenesisValue,
  seededPack,
  seedGenesis,
} from "../../simulator/src/genesis.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
} from "../../world-pack-sdk/src/index.js";
import { type Accounts, accountEvidence, noteAccounts } from "./play-account.js";
import { arrival, passivePack } from "./play-arrival.js";
import type { PlayBranches } from "./play-branches.js";
import { answers, type Feedback } from "./play-feedback.js";
import { type PlayRuleState, playRules } from "./play-rules.js";
import type { seating } from "./play-starters.js";
import { hear, remember } from "./play-words.js";

export interface Position {
  accounts?: Accounts;
  words?: Record<number, string[]>;
  seating: ReturnType<typeof seating>;
  rules?: PlayRuleState;
  document: PartitionStateDocument;
  clock: TimelineClockPolicy;
  sequence: number;
  /** The private assignment can disappear from open games in the same command. */
  start?: AssignedStart["start"];
  /** Awards in this command and its due work. Ended games retain only totals. */
  awards: readonly { gameId: string; points: string }[];
}

const economies = new WeakMap<object, WorldBehaviorPack["policy"]>();

/** The behavior installed beside a played visitor policy: its shops and trading. */
export const economyOf = (policy: object) => economies.get(policy);

export function person(player: number, position: Position) {
  return {
    principalId: decodeOpaqueId(`player-${player}`, "PrincipalId"),
    personaId: decodeOpaqueId(
      position.seating[player - 1]?.persona ?? `guest-${player}`,
      "WorldPersonaId",
    ),
    worldMembershipId: decodeOpaqueId(`member-${player}`, "WorldMembershipId"),
  };
}

export async function seedPack(directory: string) {
  const source = readableSdkSource(await readPackDirectory(directory));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) return built;
  const seed = await seedGenesis(
    { artifact: built.value.artifact, source: built.value.source },
    ports,
  );
  if (!seed.ok) return seed;
  return { ok: true, source, seed: seed.value } as const;
}

export async function playWorld(directory: string, script = false) {
  const result = await seedPack(directory);
  if (!result.ok) return result;
  const { source, seed } = result;
  return seededPlayWorld(
    source,
    seed,
    false,
    script ? { arrival: await arrival(source, seed) } : undefined,
  );
}

export function seededPlayWorld(
  source: SdkSource,
  seed: SeedGenesisValue,
  liftSeals = false,
  script?: { arrival: Awaited<ReturnType<typeof arrival>> },
  trial?: {
    game: string;
    start: string;
    body: string;
    outcomes: number[];
    budget: { remaining: number };
  },
) {
  const pack = seededPack(seed)!;
  const bundle = seed.bundle;
  const behavior = behaviorPackOf(pack, bundle.artifact) ?? (script ? passivePack(seed) : null);
  const policies = pack.policies.map(({ id, version, path }) => ({
    id,
    version,
    value: decodeResource(source.resources[path]!, path),
  }));
  const perception = perceptionPolicyOf(policies);
  const raw = policies.find(
    ({ value }) =>
      value && typeof value === "object" && "type" in value && value.type === VISITOR_POLICY_TYPE,
  )?.value;
  if (!behavior || !raw || (!script && (pack.openingRun || !pack.clockPolicy.time)))
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_WORLD",
        path: "manifest",
        message:
          "Use a visitor world with behavior and an explicit clock mode, without an opening run.",
      },
    } as const;
  const parsed = parseVisitorPolicy(raw);
  let policy: typeof parsed =
    liftSeals && parsed.fastenings
      ? { ...parsed, fastenings: parsed.fastenings.map(({ sealed, ...item }) => item) }
      : parsed;
  if (trial && policy.games) {
    policy = {
      ...policy,
      games: policy.games.map((g) =>
        g.id !== trial.game || !g.starts
          ? g
          : {
              ...g,
              starts: {
                ...g.starts,
                initial: g.starts.initial.map((s) =>
                  s.id === trial.start ? { ...s, body: trial.body } : s,
                ),
              },
            },
      ),
    };
  }
  economies.set(policy, behavior.policy);
  const { state, randomState, schedules } = script?.arrival?.document ?? bundle;
  const own = !pack.clockPolicy.time || pack.clockPolicy.time === "own";
  const initialClock = createTimelineClockPolicy(
    own ? pack.clockPolicy : { ...pack.clockPolicy, time: "play" },
    state.simulationTime,
    0n,
  );
  const initial: Position = {
    // Genesis has just run the kernel. Its public bundle erases the schedule payload type.
    document: { state, randomState, schedules: schedules as PartitionStateDocument["schedules"] },
    clock: own ? { ...initialClock, running: true } : initialClock,
    ...(script?.arrival?.rules && { rules: script.arrival.rules }),
    seating: [],
    sequence: 0,
    awards: [],
  };
  const { tenantId, worldId, timelineId, partitionId } = state;
  const target = { tenantId, worldId, timelineId };
  const binding = decodeActorTargetBinding({ ...target, kind: "world", id: worldId });
  const route = {
    partitionId,
    spaceId: decodeOpaqueId(policy.entrySpaceId, "SpaceId"),
    streamId: decodeOpaqueId("play", "StreamId"),
  };
  const privacyCeiling = decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] });
  const installed = {
    policy,
    contentHash: behavior.contentHash,
    ...(behavior.policy.shops && { shopQuoteSalt: randomUUID() }),
    spaceDefinitions: pack.spaces,
    ...(pack.facts && { facts: pack.facts }),
  };
  const sources = {
    behaviorFor: async () => behavior,
    visitorPolicyFor: async () => policy,
    spacesFor: async () => pack.spaces,
    visitorFactsFor: async () => pack.facts,
  };

  const questions =
    policy.notebook && policy.games?.some((g) => g.question)
      ? { ...policy, ...(pack.facts && { facts: pack.facts }) }
      : undefined;
  const words = new Set(policy.fastenings?.flatMap((f) => (f.word ? [f.word] : [])));
  async function submit(
    before: Position,
    player: number,
    type: string,
    payload: object,
    roles: readonly string[],
    branches?: PlayBranches,
    warningActHash?: string,
    inspect?: (offers: readonly VisitorOffer[]) => void,
    feedback?: Feedback,
  ) {
    // A walk can only say a password its player has learned.
    if (!feedback && words.size && "text" in payload) {
      const known = remember({ ...before }, player, words, []);
      const unlearned = new Set([...words].filter((word) => !known.has(word)));
      if (remember({}, player, unlearned, [String(payload.text)]).size)
        return { refusal: "unlearned-word" } as const;
    }
    const identity = person(player, before);
    const memberships = new Map(before.seating.map((s) => [s.persona, s.roles]));
    const knowledge: Pick<Position, "words" | "accounts"> = {
      ...(before.words && { words: before.words }),
      ...(before.accounts && { accounts: before.accounts }),
    };
    const action = "action" in payload && payload.action;
    const instance =
      action &&
      typeof action === "object" &&
      "kind" in action &&
      action.kind === "game-account" &&
      "gameId" in action
        ? before.document.state.games?.open.find((g) => g.gameId === action.gameId)
        : undefined;
    const question = instance && policy.games?.find((g) => g.id === instance.game);
    const evidence = question && accountEvidence(before, player, question);
    const seats =
      words.size || feedback
        ? new Map(before.seating.map((seat, index) => [seat.persona, index + 1]))
        : undefined;
    const sequence = before.sequence + 1;
    const id = `play-${sequence}`;
    const authorization = {
      tenantId,
      principalId: identity.principalId,
      callerKind: "person",
      authentication: {
        method: "issuer-token",
        issuer: "local-play",
        authenticatedAt: 0,
        expiresAt: 1,
      },
      privacyCeiling,
    } as const;
    const rawCommand = {
      schemaVersion: 1,
      commandId: id,
      type,
      target: constructActorAddress(binding),
      expected: { partitionRevision: before.document.state.revision.toString() },
      issuedAt: pack.clockPolicy.wallEpoch,
      context: { version: 1, correlationId: id, requestId: id },
      attribution: { ...identity, effectiveActorId: identity.personaId, causalRootActionId: id },
      payload: { schemaVersion: 1, ...payload },
    };
    const command = decodeCommandEnvelope(rawCommand, binding, (value) => value);
    const authorityDecision = allowDecision({
      ...target,
      commandId: command.commandId,
      attribution: command.attribution,
      inputs: {
        ...authorization,
        ...identity,
        roles: (memberships.get(identity.personaId) ?? roles).map((role) =>
          decodeOpaqueId(role, "RoleId"),
        ),
        grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
      },
    });
    let deedHappened = true;
    const listener = type === "visitor.say" && "actorId" in payload && String(payload.actorId);
    let addressed = false;
    let stanceWords: string | undefined;
    let defaultedGame: string | undefined;
    let start: AssignedStart["start"] | undefined;
    const awards: { gameId: string; points: string }[] = [];
    const rules = pack.rules.length
      ? playRules(
          pack.rules,
          perception,
          {
            target,
            route,
            authorization: {
              tenantId,
              privacyCeiling,
              principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
            },
          },
          before.rules,
        )
      : undefined;
    // Rule transitions, resident trials and script undo need immutable positions.
    const snapshot =
      !!script ||
      !!rules ||
      !!policy.residentDecisions?.length ||
      policy.games?.some((game) => game.turns?.characters);
    let live = new LivePartition(before.document);
    let clock = before.clock;
    let continuation: LockedPartitionState["continuation"];
    const visitors = visitorsOf(before.document.state);
    const here = visitors.body(identity)?.spaceId;
    const runtime: DueWorkPorts = {
      ...(evidence && { accountEvidence: evidence }),
      ...(type === "visitor.referee" && {
        referee: {
          alias: "local",
          words: {
            alias: "local",
            around: {
              people: visitors
                .all()
                .filter(isPlaced)
                .filter((body) => body.spaceId === here && body.personaId !== identity.personaId)
                .map(({ personaId: id }) => ({ id, name: id })),
              residents:
                here &&
                !visitorDark(policy, here, before.document.state, sensesOf(visitors, identity))
                  ? before.document.state.entities
                      .filter((e) => isCharacter(e) && e.spaceId === here)
                      .flatMap((e) => {
                        const item = policy.entities.find((one) => one.id === e.objectId);
                        return item && !item.discoverBy ? [{ id: item.id, name: item.name }] : [];
                      })
                  : [],
              passed: [],
            },
          },
          async dispatch(): Promise<never> {
            throw new Error("Local menu cannot dispatch");
          },
        },
      }),
      behavior: sources,
      perception: { policyFor: async () => perception },
      visitors: installed,
      mayStop: async () => true,
      dueWork: {
        pendingWork: async () => ({
          revision: live.head.revision,
          simulationTime: live.head.simulationTime,
          nextDueAt: live.document.schedules[0]?.dueAt ?? null,
          ...(continuation && { continuation }),
        }),
        dueSchedules: async (_auth, _scope, through) =>
          live.document.schedules
            .filter((item) => item.dueAt <= through)
            .map((item) => ({ ...item, scheduleId: item.id })),
      },
      journal: {
        async executeWorldCommand(request, step) {
          const document = live.document;
          const { state } = document;
          const visitors = visitorsOf(state);
          const bodies = visitors.all().filter(isPlaced);
          const anchor = visitors.body(identity)?.spaceId ?? null;
          const to =
            type === "visitor.whisper" && "recipient" in payload ? payload.recipient : undefined;
          const local =
            to && typeof to === "object" && "personaId" in to
              ? bodies.filter((body) => body.spaceId === anchor && body.personaId === to.personaId)
              : [];
          const recipient = local.length === 1 ? local[0] : undefined;
          const picks =
            feedback && request.command.commandId === command.commandId
              ? answers(policy, state.revision, feedback.choices)
              : undefined;
          const locked: LockedPartitionState = {
            ...(picks && { characterAnswers: picks }),
            ...(branches && { exploreOutcome: branches.pick }),
            document,
            ...(!snapshot && { live }),
            players: visitors.all().filter((v) => !v.needs?.diedBy),
            clockPolicy: clock,
            schedules: document.schedules.map(encodeScheduleItem),
            revision: state.revision,
            coveredHeadSequence: 0n,
            packContentHash: installed.contentHash,
            ...(continuation && { continuation }),
            ...(warningActHash && { warningActHash }),
            visitorAnchor: anchor,
            visitorListeners: bodies,
            visitorRoles: Object.fromEntries(
              bodies.map((body) => [visitorKey(body), memberships.get(body.personaId) ?? roles]),
            ),
            visitorSenses: sensesOf(visitors, identity),
            holdings: {
              ...(recipient && {
                presentRecipient: {
                  recipientPersonaId: recipient.personaId,
                  recipientPrincipalId: recipient.principalId,
                  recipientWorldMembershipId: recipient.worldMembershipId,
                },
              }),
              possessions: state.entities.flatMap(({ objectId, heldBy }) =>
                heldBy ? [{ objectId, holder: heldBy }] : [],
              ),
              presentPersonas: bodies
                .filter((body) => body.spaceId === anchor && body.personaId !== identity.personaId)
                .map((body) => body.personaId),
            },
          };
          const body = visitors.body(identity);
          if (inspect && body && request.route) {
            const preview = previewGame(
              [{ ...request, route: request.route }, locked, installed, behavior!],
              document,
              body,
              (id) => ({ id, name: id }),
            );
            if (preview.offers) inspect(preview.offers);
          }
          const append = step(locked);
          live.settle(append.state !== undefined);
          if (snapshot && append.state)
            live = new LivePartition(decodePartitionState(append.state));
          if (append.outcome === "committed") {
            for (const event of append.events) {
              feedback?.decision(event);
              if (questions)
                noteAccounts(
                  knowledge,
                  questions,
                  live.document.state,
                  perception,
                  request.command.commandId,
                  event,
                );
              if (seats)
                hear(
                  knowledge,
                  words,
                  seats,
                  live.document.state,
                  perception,
                  request.command.commandId,
                  event,
                  feedback
                    ? (seat, text) => {
                        if (seat === player) feedback.messages.push(text);
                      }
                    : undefined,
                );
              const { type, payload } = event;
              if (type === "visitor.holding" && policy.bodies) {
                const assigned = assignedStartOf(payload);
                if (assigned?.by.personaId === identity.personaId) start = assigned.start;
              }
              if (type === "social.answered")
                stanceWords = stanceLines({ events: [event] } as never);
              if (payload && typeof payload === "object" && "witnesses" in payload)
                addressed ||= (payload.witnesses as unknown[]).includes(listener);
              if (
                type !== VISITOR_COMMONS ||
                !payload ||
                typeof payload !== "object" ||
                !("fact" in payload)
              )
                continue;
              const fact = gameFactOf(payload.fact);
              feedback?.award(fact, identity);
              if (fact?.action === "game-try") {
                deedHappened = fact.happens;
                if (fact.source === "fair-default") defaultedGame = fact.gameId;
              }
              // A resident's points are no evidence that a player can earn them.
              if (fact?.action === "game-points" && fact.principalId !== "game-character")
                awards.push({ gameId: fact.gameId, points: fact.points });
            }
          }
          clock = append.clockPolicy ?? clock;
          continuation = append.continuation
            ? {
                commandId: append.continuation.commandId,
                record: decodeWorldContinuation(append.continuation),
              }
            : undefined;
          if (rules && append.outcome === "committed")
            await rules.committed(
              state,
              request.command.commandId,
              request.command.type,
              append.events,
              !!continuation,
              runtime,
            );
          return {
            value: append.stableResult,
            receiptVersion: 2,
            events: [],
            projectionDelta: append.projectionDelta,
            ...(append.outcome === "rejected" && { outcome: append.outcome }),
          };
        },
      },
    };
    const result = await executeWorldCommand(
      {
        authorization,
        command,
        commandBytes: canonicalBytes(rawCommand),
        route,
        authorityDecision,
        trustedWallTime: () => 0n,
      },
      runtime,
    );
    if (rules?.stopped) return { stopped: rules.stopped } as const;
    // A queued act can still change the world. Pruning it as refused could hide a win.
    if (result.value.status === "waiting") return { stopped: result.value.status } as const;
    if (
      result.value.status === "refused" &&
      result.value.refusal.code === "confirmation-required"
    ) {
      const { refusal } = result.value;
      if (!warningActHash && "actHash" in refusal && typeof refusal.actHash === "string")
        return { warning: refusal.actHash, id } as const;
      return { stopped: "confirmation unavailable" } as const;
    }
    if (feedback && result.value.status === "refused")
      feedback.reason = result.value.refusal.reason;
    if (result.value.status !== "committed")
      return {
        refusal:
          result.value.status === "refused" ? result.value.refusal.code : result.value.reasonCode,
      } as const;
    if ((words.size || feedback) && "examined" in result.value) {
      const seen = result.value.examined;
      if (seen && typeof seen === "object" && "text" in seen && typeof seen.text === "string") {
        feedback?.messages.push(seen.text);
        remember(knowledge, player, words, [seen.text]);
      }
    }
    if (feedback)
      feedback.messages.push(
        ...(result.value.sounds ?? []),
        ...(result.value.elementOutcomes ?? []),
      );
    // An addressed resident answers by the pack's stances. No model is ever asked.
    if (addressed && listener && "text" in payload) {
      const actorId = listener;
      const { heard } = stancesOnMessage(
        behavior!.policy.stances,
        [],
        actorId,
        String(payload.text),
      );
      if (heard) {
        await executeStanceAnswer(
          {
            authorization: {
              tenantId,
              privacyCeiling,
              principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
            },
            target,
            route,
          },
          {
            actorId,
            speaker: { principalId: identity.principalId, personaId: identity.personaId },
            heard,
            sessionId: "play",
            messageId: id,
            silent: false,
          },
          true,
          runtime,
        );
        if (stanceWords) feedback?.messages.push(stanceWords);
      }
    }
    const through =
      own && result.value.nextFreeAt ? BigInt(result.value.nextFreeAt) : clock.simulationAnchor;
    const due = await advanceDueWork(
      { authorization, target, route, through, settle: true },
      runtime,
    );
    if (rules?.stopped) return { stopped: rules.stopped } as const;
    if (rules && due.status === "refused") {
      const last = due.commands.at(-1)?.value;
      if (last?.status === "refused")
        return {
          stopped: "world.advance refused: " + (last.refusal.check ?? last.refusal.code),
        } as const;
    }
    if (due.status === "pending" || due.status === "refused")
      return { stopped: due.status } as const;
    return {
      deedHappened,
      defaultedGame,
      position: {
        seating: before.seating,
        document: live.document,
        ...knowledge,
        clock,
        sequence,
        ...(start && { start }),
        awards,
        ...(rules && { rules: rules.state }),
      },
    } as const;
  }
  // A warning records no play. Confirm the same choice once on the same
  // revision, with the receipt and hash the world just returned.
  async function act(
    before: Position,
    player: number,
    type: string,
    payload: object,
    roles: readonly string[] = GUEST_PLAYER_ROLES,
    branches?: PlayBranches,
    feedback?: Feedback,
  ) {
    const first = await submit(
      before,
      player,
      type,
      payload,
      roles,
      branches,
      undefined,
      undefined,
      feedback,
    );
    if (first.warning === undefined) return first;
    const confirmed = await submit(
      { ...before, sequence: before.sequence + 1 },
      player,
      type,
      { ...payload, confirmCommandId: first.id },
      roles,
      branches,
      first.warning,
      undefined,
      feedback,
    );
    if (confirmed.warning !== undefined) return { stopped: "confirmation unavailable" } as const;
    return confirmed;
  }

  // Save the visible choice across routes, but submit the current menu's exact payload.
  function routeOffer(offer: VisitorOffer): VisitorOffer {
    const { kind, help, objectId } = offer.act;
    if (kind === "talk") return { ...offer, payload: { ...offer.payload, actorId: offer.act.to } };
    // The route matches the same visible terms in a fresh world. Only the
    // current menu's command payload carries that world's stock tag.
    if (kind === "shop-buy") {
      const { stockTag, ...act } = offer.act;
      return { ...offer, act };
    }
    // Only one lift request is open per asker/helper pair.
    if (
      (kind === "accept" || kind === "decline") &&
      help === "lift" &&
      typeof objectId === "string" &&
      /^pending-lift-\d+$/u.test(objectId)
    )
      return { ...offer, act: { ...offer.act, objectId: "pending-lift" } };
    return offer;
  }

  // Stop at the same preparation boundary as the words client. There is no
  // referee journal or provider here. Keep only this expansion's menus.
  const views = new WeakMap<Position, VisitorWordsMenu>();
  const typedMenus = new WeakMap<Position, Set<number>>();
  const menus = new WeakMap<Position, Map<number, readonly VisitorOffer[]>>();
  async function menu(
    position: Position,
    player: number,
    roles: readonly string[] = GUEST_PLAYER_ROLES,
    includeShoves = false,
  ) {
    const cache = menus.get(position) ?? new Map<number, readonly VisitorOffer[]>();
    if (cache.has(player) && (!includeShoves || typedMenus.get(position)?.has(player)))
      return cache.get(player);
    let typed: readonly VisitorOffer[] | undefined;
    try {
      await submit(
        position,
        player,
        "visitor.referee",
        { action: "What now?" },
        roles,
        undefined,
        undefined,
        includeShoves
          ? (offers) => {
              typed = offers;
              const players = typedMenus.get(position) ?? new Set<number>();
              players.add(player);
              typedMenus.set(position, players);
            }
          : undefined,
      );
    } catch (error) {
      if (!(error instanceof RefereePrepared)) throw error;
      const view = error.prepared.request.menu;
      if (script && view) views.set(position, view);
      // A typed sentence can also be read as a report, an excerpt or a way nobody sees. The first two
      // are other readings of the same act, and the last is refused without a command.
      let offers = view?.acts
        .filter((offer) => !offer.act.speech && !offer.refusal)
        .map(routeOffer);
      // The words menu only lists props mentioned in the prompt. A typed look offers every loose prop in view.
      for (const offer of typed ?? []) {
        if (
          offer.act.kind === "shove" &&
          offer.act.objectId &&
          offers &&
          !offers.some((o) => o.act.kind === "shove" && o.act.objectId === offer.act.objectId)
        )
          offers.push(offer);
      }
      if (words.size && view && offers) {
        const visible = [view.place, ...view.exits, ...view.things].flatMap((item) => [
          item.name,
          item.description,
        ]);
        for (const lesson of knownTo(
          { ...policy, ...(pack.facts && { facts: pack.facts }) },
          position.document.state,
          personaHolder(person(player, position).personaId),
        )) {
          if (lesson.writing) visible.push(lesson.writing);
        }
        const known = remember(position, player, words, visible);
        if (known.size) {
          offers = [
            ...offers,
            ...offers.flatMap((offer) => {
              if (offer.whole !== "text" || !["say", "whisper"].includes(offer.act.kind)) return [];
              const { recipient } = offer.payload;
              if (recipient && (recipient as { kind: string }).kind !== "persona") return [];
              const { whole, ...spoken } = offer;
              return [...known].map((text) => ({
                ...spoken,
                act: { ...offer.act, text },
                payload: { ...offer.payload, text },
              }));
            }),
          ];
        }
      }
      if (offers) {
        cache.set(player, offers);
        menus.set(position, cache);
      }
      return offers;
    }
    return undefined;
  }
  return {
    ok: true,
    initial,
    view(position: Position) {
      return views.get(position);
    },
    perform(position: Position, type: string, payload: object, feedback: Feedback) {
      return act(position, 1, type, payload, position.seating[0]!.roles, undefined, feedback);
    },
    hasWords: words.size > 0,
    genesis: { source, seed },
    trial,
    act,
    menu,
    policy,
    rawPolicy: raw as Record<string, unknown>,
    rules: pack.rules,
    behavior: behavior.policy,
  } as const;
}
