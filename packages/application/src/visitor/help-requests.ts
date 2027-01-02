import { sentenceName } from "@clockgrove/contracts";
import {
  guestLabel,
  type Holder,
  invitation,
  isCharacter,
  openLifts,
  sameHolder,
} from "@clockgrove/domain";
import {
  actingHolder,
  hasFullDetail,
  senseSubject,
  visitorBodySenses,
  visitorDark,
} from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";
import { othersIn } from "./finding.js";
import { visitorScene } from "./offers.js";

function surroundings(act: VisitorAct) {
  return visitorScene(act, "", { people: [], residents: [], passed: [] });
}

/** Describe only what the person answering could pick out in their own look. */
export function staleReply(act: VisitorAct, by: Holder) {
  const self = actingHolder(act);
  const lift = openLifts(act.state).find((one) => {
    const ask = invitation(one, self);
    return ask && sameHolder(ask.by, by);
  });
  const way = act.state.waySupport?.find(
    (one) =>
      !one.agreed &&
      by.kind === "persona" &&
      one.by === by.personaId &&
      sameHolder(one.helper, self) &&
      one.spaceId === act.spaceId,
  );
  const scene = surroundings(act);
  const code = "not-asked";
  if (lift) {
    const load = scene?.things.find((one) => one.objectId === lift.objectId);
    const name = load ? sentenceName(load) : "something";
    return { code, reason: "They are now asking you to lift " + name + "." };
  }
  if (way) {
    const exit = scene?.exits.some((one) => one.name === way.exit) ? way.exit : "a way";
    const task =
      way.help === "leg-up"
        ? "give a leg up at " + exit
        : way.help === "steady"
          ? "steady " + exit
          : "hold " + exit + " open";
    return { code, reason: "They are now asking you to " + task + "." };
  }
  return { code, reason: "They are not asking you for that help here." };
}

export function suggestHelper(
  act: VisitorAct,
  other: Holder,
  denial: { code: string; reason: string },
  able: (person: Holder) => boolean,
) {
  if (denial.code !== "cannot-help") return denial;
  const { state, spaceId, policy } = act;
  const scene = surroundings(act);
  if (!scene) return denial;
  const senses = visitorBodySenses(policy);
  const dark = visitorDark(policy, spaceId, state, act.senses);
  const anchor = { observerId: "scene:" + act.personaId, spaceId, ceiling: "full" } as const;
  const recognised = (subject?: (typeof state.entities)[number]) =>
    senses.includes("sight") &&
    (!dark || (!subject && senses.includes("hearing"))) &&
    (!act.perception ||
      hasFullDetail(
        senseSubject(
          state,
          act.perception.policy,
          anchor,
          subject,
          `presence:${subject?.objectId ?? "visitor"}:${state.revision}`,
          dark ? "sound" : "sight",
        ),
        anchor.observerId,
      ));
  const people = recognised()
    ? (state.visitors ?? []).flatMap((body) => {
        const name = body.playerName ?? guestLabel(body.personaId);
        return name && body.spaceId === spaceId && !body.needs?.diedBy
          ? [{ id: body.personaId, name }]
          : [];
      })
    : [];
  const things = scene.things.filter(({ entity }) => isCharacter(entity) && recognised(entity));
  const next = othersIn({ ...scene, people, things }).find(
    ({ person }) => !sameHolder(other, person) && able(person),
  );
  if (!next) return denial;
  const name = sentenceName(things.find(({ id }) => id === next.id) ?? next);
  return { ...denial, reason: `${denial.reason} Try asking ${name}.` };
}
