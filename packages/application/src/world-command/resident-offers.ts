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

export function peopleHere(act: VisitorAct, label: (personaId: string) => string) {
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
    return [{ id: body.personaId, name: label(body.personaId) }];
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
  if (listed.unseen) return;
  if (listed.whole) {
    yield {
      ...listed,
      says: listed.says + ": " + words,
      payload: {
        ...listed.payload,
        [listed.whole]: words,
        ...(listed.type === "visitor.say" && listed.resident && { actorId: listed.resident.id }),
      },
    };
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
        for (const i of ask.of.keys())
          yield* bind(
            index + 1,
            { ...answer, picked: { ...answer.picked, [field]: i } },
            description,
          );
        break;
      case "amount":
        // A trade offer is preflighted by its family with one unit. The
        // selected offer gets its quantities separately, after admission.
        if (listed.act.kind === "trade-offer") yield* give(1);
        else for (const n of numbers(ask.most, 1)) yield* give(n, ` (${field} ${n})`);
        break;
      case "some": {
        const keep = ask.keep ?? [];
        if (ask.orNone) yield* give(keep);
        else if (ask.of.length) yield* give([...keep, ask.of[0]!.value]);
        break;
      }
      case "words": {
        const text = [...words].slice(0, ask.most).join("");
        yield* give({ from: 0, to: text.length }, ask.apart ? "" : ": " + text);
      }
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

// Only the selected offer needs these answers. Keep unnamed members out of
// the questions and carry them forward exactly as the visitor family asks.
export function* selectOperands(
  listed: VisitorOffer,
  payload: VisitorOffer["payload"],
  phrases: readonly string[],
): Generator<Record<string, string>, VisitorOffer["payload"], string | undefined> {
  const values: Record<string, string | number | string[]> = {};
  for (const [field, ask] of Object.entries(listed.asks ?? {})) {
    if (ask.kind === "amount" && listed.act.kind === "trade-offer") {
      // Narrow a large range by MAX_GAME_CONDITIONS at each question.
      // Even the largest safe integer needs only a handful of choices.
      let low = 1;
      let high = ask.most;
      while (low < high) {
        const width = Math.ceil((high - low + 1) / MAX_GAME_CONDITIONS);
        const options: Record<string, string> = {};
        for (let n = low; n <= high; n += width) {
          const end = Math.min(n + width - 1, high);
          options[String(n)] = field + " " + (end === n ? n : n + "–" + end);
        }
        const reply: string | undefined = yield options;
        if (!reply || !Object.hasOwn(options, reply)) break;
        low = Number(reply);
        high = Math.min(high, low + width - 1);
        if (low === high) values[field] = low;
      }
    }
    if (ask.kind === "words" && !ask.apart) {
      const options = Object.fromEntries(
        phrases.map((phrase, index) => [String(index), ask.says + ": " + phrase]),
      );
      const reply = yield options;
      if (reply && Object.hasOwn(options, reply))
        values[field] = [...phrases[Number(reply)]!].slice(0, ask.most).join("");
    }
    if (ask.kind === "some") {
      const chosen = [];
      for (const item of ask.of) {
        const reply = yield { yes: item.asks + " Yes", no: item.asks + " No" };
        if (reply === "yes") chosen.push(item.value);
      }
      if (chosen.length || ask.orNone) values[field] = [...(ask.keep ?? []), ...chosen];
    }
  }
  return Object.keys(values).length
    ? { ...payload, action: { ...(payload.action as object), ...values } }
    : payload;
}
