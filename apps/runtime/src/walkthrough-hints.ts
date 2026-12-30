import { previewGame, type VisitorOffer, visitorActKind } from "@clockgrove/application";
import {
  type GameCondition,
  type GameDeclaration,
  type GameHintLevel,
  type OpenGame,
  samePerson,
  type WorldState,
} from "@clockgrove/domain";
import {
  holdingView,
  isPlaced,
  lookAsVisitor,
  MAXIMUM_WAIT_MS,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import type { HintProgress } from "@clockgrove/persistence";
import { accountEvidence } from "./game-account.js";
import { importedStep } from "./hint-route.js";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { peopleHere, recognisedLook } from "./visitor-looks/people.js";
import { withVisitorSnapshot } from "./visitor-looks/way-back.js";

function scopeOf(game: GameDeclaration, read: SightedRead) {
  const { policy } = read.sight;
  const things = new Set<string>();
  const acts = new Set<string>();
  const thresholds = new Set<number>();
  const conditions = new Set<GameCondition["is"]>();
  const plays: string[][] = [];
  function visit(c: GameCondition): void {
    conditions.add(c.is);
    if ("thing" in c && c.thing) things.add(c.thing);
    switch (c.is) {
      case "all":
      case "any":
        return c.of.forEach(visit);
      case "not":
        return visit(c.of);
      case "elapsed":
        thresholds.add(c.ms);
        break;
      case "acted":
        acts.add(c.act);
        break;
      case "thing-inside":
        things.add(c.container);
        break;
      case "move-is":
        plays.push([...c.pieces]);
        break;
    }
  }
  for (const { when } of [...game.endings, ...(game.score?.points ?? []), ...(game.actRules ?? [])])
    visit(when);
  const exits = policy.spaces.flatMap((s) => s.exits);
  for (const e of exits) if (e.requires) things.add(e.requires.entityId);
  for (const lock of policy.fastenings ?? []) {
    if (lock.keyId) things.add(lock.keyId);
    for (const id of lock.alternateKeys ?? []) things.add(id);
    if ("entityId" in lock.on) things.add(lock.on.entityId);
  }
  const fasten = !!policy.fastenings?.length;
  const bridge = exits.some((e) => e.way?.gapMm !== undefined);
  const help = fasten || bridge || exits.some((e) => e.way?.high || e.way?.steady);
  const all =
    !!game.walkthroughHints?.route ||
    !!game.tests?.length ||
    conditions.has("amount") ||
    conditions.has("sound-stopped") ||
    conditions.has("sound-returned") ||
    conditions.has("thing-state") ||
    conditions.has("acted");
  const dark = policy.spaces.some((s) => s.dark || s.darkWhen);
  for (const item of policy.entities)
    if (all || bridge || item.toolUses || (dark && item.light)) things.add(item.id);
  for (const entity of read.state.entities)
    if (entity.containment?.containerId && things.has(entity.containment.containerId))
      things.add(entity.objectId);
  for (const id of things) {
    const parent = read.state.entities.find((e) => e.objectId === id)?.containment?.containerId;
    if (parent) things.add(parent);
  }
  const handles = new Set(
    [...things].map((id) => {
      const item = visitorItemById(policy, id);
      return item ? visitorHandle(policy, item) : id;
    }),
  );
  const discover =
    conditions.has("sensed") ||
    policy.entities.some((item) => things.has(item.id) && item.discoverBy);
  const joint =
    help ||
    !!game.turns ||
    !!game.question ||
    !!policy.holdings ||
    !!game.score?.shared ||
    game.endings.some((ending) => ending.others === "win") ||
    conditions.has("thing-in") ||
    conditions.has("thing-state") ||
    conditions.has("amount") ||
    conditions.has("acted") ||
    conditions.has("sound-stopped") ||
    conditions.has("sound-returned");
  function relevant({ act, type, payload }: VisitorOffer) {
    const { kind, objectId } = act;
    if (kind === "wait") return false;
    if (acts.has(visitorActKind(type, payload)) || acts.has(kind)) return true;
    switch (kind) {
      case "move":
      case "drop":
      case "let-go":
        return true;
      case "listen":
      case "touch":
      case "taste":
      case "smell":
        return all || discover;
      case "light":
      case "extinguish":
        return dark || all || things.size > 0;
      case "use":
      case "tear":
      case "shove":
        return all || exits.some((e) => e.requires?.state === "opened");
      case "pickup":
      case "take-out":
      case "put":
      case "lift":
      case "give":
        return typeof objectId === "string" && handles.has(objectId);
      case "fasten":
      case "unfasten":
      case "force":
      case "bar":
      case "brace":
        return fasten || bridge || all;
      case "accept":
      case "accept-gift":
        return true;
      case "leg-up":
      case "steady":
      case "hold-open":
        return joint;
      case "game-choose":
      case "game-pass":
        return !!game.turns;
      default:
        return (
          kind.startsWith("amount-") && (conditions.has("amount") || !!game.walkthroughHints?.route)
        );
    }
  }
  return {
    relevant,
    thresholds,
    wait: acts.has("wait"),
    plays,
    joint,
    things,
    dark,
    conditions,
    elapsed: Math.max(0, ...thresholds),
  };
}

function* candidates(
  offers: readonly VisitorOffer[],
  state: WorldState,
  read: SightedRead,
  scope: ReturnType<typeof scopeOf>,
  open: OpenGame,
  actor: NonNullable<WorldState["visitors"]>[number],
): Generator<VisitorOffer> {
  const available = offers.filter(
    (o) =>
      !o.unseen &&
      !o.resident &&
      !o.whole &&
      scope.relevant(o) &&
      (!o.act.gameId || o.act.gameId === open.gameId),
  );
  for (const offer of available) if (offer.act.kind === "move") yield offer;
  const waits = new Set<number>();
  if (scope.wait) waits.add(1);
  for (const ms of scope.thresholds) {
    const remaining = (open.from ?? open.since!) + BigInt(ms) - state.simulationTime;
    if (remaining <= 0n) continue;
    waits.add(Math.ceil(Math.min(Number(remaining), MAXIMUM_WAIT_MS) / 60000));
  }
  for (const minutes of waits) {
    yield {
      act: { kind: "wait", minutes },
      type: "visitor.wait",
      payload: { schemaVersion: 1, minutes },
      says: `wait ${minutes} minute${minutes === 1 ? "" : "s"}`,
    };
  }
  const phase = read.sight.policy.games
    ?.find((g) => g.id === open.game)
    ?.turns?.phases.find((p) => p.id === open.turn?.phase);
  const hand = holdingView(read.sight.policy.holdings, state.privateHoldings, actor, []);
  const commons = (action: object, kind: string, says: string) => ({
    act: { kind },
    says,
    type: "visitor.commons",
    payload: { schemaVersion: 1, action },
  });
  if (phase?.rule === "sealed" && phase.choose?.by === "bid" && open.turn?.round) {
    for (let bid = 0; bid <= phase.choose.most; bid++)
      yield commons(
        { kind: "game-choose", gameId: open.gameId, round: open.turn.round, option: String(bid) },
        "game-choose",
        "bid " + bid + " in secret",
      );
  }
  for (const piece of hand?.pieces ?? [])
    yield commons({ kind: "play", pieceId: piece.id }, "play", `play ${piece.name}`);
  for (const table of hand?.tables ?? []) {
    if (table.gameId !== open.gameId) continue;
    for (const pile of table.piles) {
      const target = { gameId: open.gameId, holdingId: table.holdingId, pileId: pile.id };
      yield commons({ kind: "draw-card", ...target }, "draw-card", `draw from ${pile.id}`);
      for (const pieceIds of [...hand!.pieces.map((p) => [p.id]), ...scope.plays]) {
        const names = pieceIds.map((id) => hand!.pieces.find((p) => p.id === id)?.name);
        if (names.every(Boolean))
          yield commons(
            { kind: "lay", ...target, pieceIds },
            "lay",
            `lay ${names.join(" and ")} on ${pile.id}`,
          );
      }
    }
  }
  for (const offer of available) if (offer.act.kind !== "move" && !offer.asks) yield offer;
  for (const offer of available) {
    if (!offer.asks || offer.act.kind === "wait") continue;
    for (const [field, ask] of Object.entries(offer.asks)) {
      if (ask.kind !== "amount") continue;
      for (let n = 1; n <= (ask.most === Number.MAX_SAFE_INTEGER ? 1 : ask.most); n++) {
        const action = { ...offer.act, [field]: n };
        yield {
          ...offer,
          act: action,
          payload: { schemaVersion: 1, action },
          says: offer.says + " (" + n + ")",
        };
      }
    }
  }
}

function describe(
  read: SightedRead,
  step: VisitorOffer,
  level: GameHintLevel,
  progress: HintProgress,
) {
  const { state, sight } = read;
  const { anchor, observer, possessions, policy } = sight;
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) return;
  const scene = livingLook({ state, sight, view });
  const { act, says, type, payload } = step;
  const { kind, exit } = act;
  const shown = [...scene.shown];
  const item = (id: unknown) => shown.find(([, thing]) => thing.id === id);
  for (const id of [act.objectId, act.containerId, act.toolId, act.targetId]) {
    if (!id) continue;
    const found = item(id);
    if (
      !found ||
      shown.filter(
        ([, t]) =>
          t.name.normalize("NFKC").toLowerCase() === found[1].name.normalize("NFKC").toLowerCase(),
      ).length !== 1
    )
      return;
  }
  if (exit && !scene.ways.some((w) => w.name === exit)) return;
  const object = item(act.objectId);
  const container = item(act.containerId);
  const tool = item(act.toolId);
  const target = item(act.targetId ?? act.target);
  let answer = says.charAt(0).toUpperCase() + says.slice(1) + ".";
  let nudge = "Consider what you can do here.";
  let pointer = object
    ? "Pay attention to " + object[1].name + "."
    : "Consider how to " + kind.replaceAll("-", " ") + ".";
  if (kind === "move") {
    progress.step = {
      event: "VisitorTransition",
      payload: { kind: "moved", fromSpaceId: anchor, exit },
    };
    nudge = "Look for a way out.";
    pointer = `Consider the way marked “${exit}”.`;
    answer = `Go through the “${exit}” exit.`;
  } else if (kind === "wait") {
    progress.step = {
      event: "ClockPolicyChanged",
      payload: { reason: type },
      until: (state.simulationTime + BigInt(Number(act.minutes) * 60000)).toString(),
    };
    nudge = "There is no need to hurry.";
    pointer = "Give it some time.";
  } else if (kind === "listen" || kind === "touch") {
    nudge = "Something may escape your eye.";
    pointer = kind === "listen" ? "Trust your ears." : "Trust your hands.";
    answer = kind === "listen" ? "Listen here." : "Feel around here.";
  } else if (kind === "use" && tool && target) {
    nudge = "Consider what a tool could do.";
    pointer = "Pay attention to " + target[1].name + ".";
    answer = `Use ${tool[1].name} to ${act.use} ${target[1].name}.`;
    progress.step = {
      event: type,
      payload: { toolId: tool[0], targetId: target[0], use: act.use },
    };
  } else if ((kind === "light" || kind === "extinguish") && target) {
    nudge = "Think about the light here.";
    pointer = "Pay attention to " + target[1].name + ".";
    if (kind === "extinguish") answer = "Extinguish " + target[1].name + ".";
    progress.step = {
      event: type,
      payload: { kind: "light-changed", objectId: target[0], burning: kind === "light" },
    };
  } else if (type === "visitor.mobility" && object) {
    if (kind === "pickup" || kind === "take-out") nudge = "Look for something you can take.";
    else nudge = "Think about what you carry.";
    if (kind === "drop") answer = "Drop " + object[1].name + ".";
    if (kind === "put" && container) answer = `Put ${object[1].name} in ${container[1].name}.`;
    if (kind === "take-out" && container)
      answer = `Take ${object[1].name} from ${container[1].name}.`;
    progress.step = {
      event: type,
      payload: {
        action: {
          ...(payload.action as object),
          objectId: object[0],
          ...(container && { containerId: container[0] }),
        },
      },
    };
  }
  return { nudge, pointer, answer }[level];
}

type Document = Parameters<typeof previewGame>[1];
type Position = { document: Document; first?: VisitorOffer; help?: boolean; deferred?: boolean };

export async function walkthroughHint(
  read: SightedRead,
  game: GameDeclaration,
  open: OpenGame,
  level: GameHintLevel,
  progress: HintProgress,
) {
  const config = game.walkthroughHints;
  const { state, sight, visitor } = read;
  if (!config || !sight.anchor || open.since === undefined) return;
  const actor = { ...visitor, principalId: read.authorization.principalId };
  const scope = scopeOf(game, read);
  const start = open.from ?? open.since;
  // A hint must not be an oracle for what another seat submitted in secret.
  if (open.sealed?.some((order) => !samePerson(order, actor))) return;
  // Even opening every door and accepting every offer cannot create a missing path.
  if (
    !config.route &&
    !open.sides &&
    !state.place &&
    !state.commons?.rooms?.length &&
    !game.turns &&
    game.endings.length > 0 &&
    game.endings.every((e) => e.others !== "win" && e.when.is === "player-in")
  ) {
    const reachable = new Set<string>([sight.anchor]);
    for (const id of reachable)
      for (const exit of sight.policy.spaces.find((s) => s.id === id)?.exits ?? [])
        reachable.add(exit.to);
    if (game.endings.every((e) => e.when.is === "player-in" && !reachable.has(e.when.space)))
      return config.unwinnable ?? "You can no longer win from here.";
  }
  const account =
    game.question && !open.accountHeld
      ? await accountEvidence(read.client, read.reader, read.scope, read.context, open.gameId)
      : undefined;
  const answers = account?.record.flatMap(({ answer, causes }) => {
    const citation = causes.find((id) => account.learned.includes(id));
    return answer && citation ? [{ answer, citation }] : [];
  });
  const answer: VisitorOffer | undefined =
    account && answers?.length === account.claims.length
      ? {
          type: "visitor.commons",
          act: { kind: "game-account" },
          says: "answer the question with evidence from your notebook",
          payload: {
            schemaVersion: 1,
            action: { kind: "game-account", gameId: open.gameId, answers },
          },
        }
      : undefined;
  const view = lookAsVisitor(sight.policy, sight.anchor, state, sight.possessions, sight.observer);
  if (!view.ok) return;
  const look = await recognisedLook(
    { ...read, view, watching: false, clockPolicy: undefined },
    read,
  );
  const nearby = new Set<string>(await peopleHere(look));
  return withVisitorSnapshot(
    read,
    "here",
    (...snapshot) => {
      const queue: Position[] = [{ document: { ...read.stored.document, state } }];
      // For a local object goal, try the player's own path and current bearers first.
      // Before declaring exhaustion, revisit these positions for other visitors' moves.
      const deferred: Position[] = [];
      const visited = new Set<string>();
      let remaining = config.maxAttempts;
      let uncertain =
        state.visitors?.some((v) => v.steppedOut && !v.needs?.diedBy) ||
        (!!game.question && !open.accountHeld && (!answer || open.players.length > 1)) ||
        !!game.turns?.characters?.length ||
        !!sight.policy.fastenings?.some((f) => f.word);
      for (let i = 0; i < queue.length || deferred.length; i++) {
        if (i === queue.length) queue.push(...deferred.splice(0));
        const at = queue[i]!;
        const current = at.document.state;
        const playing = current.games?.open.find((g) => g.gameId === open.gameId);
        if (!playing) continue;
        const bodies = (current.visitors ?? [])
          .filter(isPlaced)
          .filter((v) => !v.needs?.diedBy && !v.steppedOut);
        const caller = bodies.find((v) => samePerson(v, actor));
        if (!caller) return;
        const key = JSON.stringify(
          [
            playing.players.map((p) => [p.status, p.awarded, p.score]),
            playing.turn,
            playing.chosen,
            playing.sealed,
            playing.pending,
            playing.accountHeld,
            Math.min(scope.elapsed, Number(current.simulationTime - start)),
            bodies.map((v) => [v.personaId, v.spaceId, v.discoveries, scope.dark && v.crossings]),
            current.entities.map((e) => [
              e.objectId,
              e.spaceId,
              e.heldBy,
              e.containment?.containerId,
              e.useCondition,
              e.resource?.quantity,
              e.burning,
              e.lifecycle,
            ]),
            current.fastenings,
            current.lifts,
            current.waySupport,
            current.gifts,
            current.privateHoldings,
          ],
          (_, v) => (typeof v === "bigint" ? String(v) : v),
        );
        if (!at.deferred) {
          if (visited.has(key)) continue;
          visited.add(key);
        }
        const helpers = bodies.filter(
          (v) =>
            v !== caller &&
            (scope.joint ||
              playing.sides ||
              current.lifts?.length ||
              current.waySupport?.length ||
              current.gifts?.length ||
              current.entities.some(
                (e) =>
                  scope.things.has(e.objectId) &&
                  e.heldBy?.kind === "persona" &&
                  e.heldBy.personaId === v.personaId,
              )),
        );
        const others =
          scope.things.size && !scope.joint
            ? bodies.filter((v) => v !== caller && !helpers.includes(v))
            : [];
        if (!at.deferred && others.length) deferred.push({ ...at, deferred: true });
        for (const body of at.deferred ? others : [caller, ...helpers]) {
          const simulation = previewGame(
            snapshot,
            at.document,
            body,
            look.person,
            body === caller ? account : undefined,
          );
          if (!simulation.offers) {
            uncertain = true;
            continue;
          }
          const offers =
            at.first || body !== caller
              ? simulation.offers
              : simulation.offers.filter((o) => {
                  const other = o.act.personId ?? o.act.to;
                  return typeof other !== "string" || nearby.has(other);
                });
          if (
            offers.some(
              (o) =>
                scope.relevant(o) &&
                o.asks &&
                Object.values(o.asks).some(
                  (a) => a.kind !== "amount" || a.most === Number.MAX_SAFE_INTEGER,
                ),
            )
          )
            uncertain = true;
          const offered = candidates(offers, current, read, scope, playing, body);
          const steps = (function* () {
            if (answer && body === caller && !playing.accountHeld) yield answer;
            yield* offered;
          })();
          if (config.route) {
            const step = importedStep(read, open, config, steps);
            return step && describe(read, step, level, progress);
          }
          for (const step of steps) {
            if (remaining-- <= 0) return;
            const document = simulation.advance(step);
            if (!document) continue;
            const first = at.first ?? step;
            const help = at.help ?? body !== caller;
            const ended = document.state.games?.ended.find((g) => g.gameId === open.gameId);
            if (!ended) queue.push({ document, first, help });
            else if (ended.players.some((p) => samePerson(p, actor) && p.result === "win"))
              return help ? "Ask someone for help." : describe(read, first, level, progress);
          }
        }
      }
      if (uncertain) return;
      return config.unwinnable ?? "You can no longer win from here.";
    },
    "everyone",
  );
}
