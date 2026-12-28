import { isCharacter, MAX_GAME_CONDITIONS } from "@clockgrove/domain";
import {
  hasFullDetail,
  screenedByCover,
  senseSubject,
  visitorBodySenses,
  visitorDark,
  visitorsOf,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../visitor/act.js";
import { offer, type VisitorOffer, type VisitorScene } from "../visitor/offers.js";
import { type VisitorOperands, withOperands } from "../visitor/operands.js";

export function peopleHere(act: VisitorAct) {
  const { state, spaceId, personaId, perception } = act;
  const senses = visitorBodySenses(act.policy);
  const dark = visitorDark(act.policy, spaceId, state, act.senses);
  if (!senses.includes("sight") || (dark && !senses.includes("hearing"))) return [];
  if (perception) {
    const anchor = { observerId: "scene:" + personaId, spaceId, ceiling: "full" } as const;
    const result = senseSubject(
      state,
      perception.policy,
      anchor,
      undefined,
      `presence:visitor:${state.revision}`,
      dark ? "sound" : "sight",
    );
    if (!hasFullDetail(result, anchor.observerId)) return [];
  }
  const visitors = visitorsOf(state);
  return (act.locked.visitorListeners ?? []).flatMap((one) => {
    const body = visitors.body(one);
    if (
      !body ||
      body.personaId === personaId ||
      body.spaceId !== spaceId ||
      screenedByCover(state, spaceId, body.coverId)
    )
      return [];
    return [{ id: body.personaId, name: body.personaId }];
  });
}

// A quantity can run to Number.MAX_SAFE_INTEGER. Keep the normal game
// choice range and the full amount. Packs can also name exact moves.
export function numbers(most: number, least: number) {
  const values = [];
  for (let n = least; n <= Math.min(most, MAX_GAME_CONDITIONS); n++) values.push(n);
  if (most > MAX_GAME_CONDITIONS) values.push(most);
  return values;
}

type Answer = Extract<VisitorOperands, { given: unknown }>;
export function* bound(listed: VisitorOffer, words: string): Generator<VisitorOffer> {
  if (listed.unseen || listed.resident) return;
  if (listed.whole) {
    yield { ...listed, payload: { ...listed.payload, [listed.whole]: words } };
    return;
  }
  if (!listed.asks) {
    yield listed;
    return;
  }
  const asks = Object.entries(listed.asks);
  function* bind(index: number, answer: Answer, description: string): Generator<VisitorOffer> {
    const pair = asks[index];
    if (!pair) {
      const ready = withOperands(listed, answer, words);
      yield { ...ready, says: ready.says + description };
      return;
    }
    const [field, ask] = pair;
    const give = (value: Answer["given"][string], label = "") =>
      bind(
        index + 1,
        { ...answer, given: { ...answer.given, [field]: value } },
        description + label,
      );
    switch (ask.kind) {
      case "one":
        if (!ask.needed) yield* bind(index + 1, answer, description);
        for (const [i, item] of ask.of.entries())
          if (!item.resident)
            yield* bind(
              index + 1,
              { ...answer, picked: { ...answer.picked, [field]: i } },
              description,
            );
        break;
      case "amount":
        for (const n of numbers(ask.most, 1)) yield* give(n, ` (${field} ${n})`);
        break;
      case "some": {
        const keep = ask.keep ?? [];
        if (ask.orNone || keep.length) yield* give(keep);
        for (const item of ask.of) yield* give([...keep, item.value], " " + item.value);
        break;
      }
      case "words":
        if (!ask.apart)
          yield* give({ from: 0, to: Math.min(ask.most ?? words.length, words.length) });
    }
  }
  yield* bind(0, { given: {}, picked: {} }, "");
}

export function* tableOffers(scene: VisitorScene) {
  const { things, act, policy } = scene;
  const residents = things.filter((t) => isCharacter(t.entity) && t.id !== act.personaId);
  yield* act.offers({ ...scene, residents });
  if (policy.carrying)
    for (const container of things) {
      if (!container.entity.containment?.capacity) continue;
      for (const item of things) {
        if (item === container || !item.loose || item.held) continue;
        const action = { kind: "placeInContainer", objectId: item.id, containerId: container.id };
        yield offer(action, `put ${item.name} into ${container.name}`, "visitor.mobility", {
          action,
        });
      }
    }
}
