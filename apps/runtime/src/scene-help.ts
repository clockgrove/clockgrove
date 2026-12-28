import type { WorldPersonaId } from "@clockgrove/contracts";
import {
  findEntity,
  type Holder,
  personaHolder,
  sameHolder,
  standsIn,
  type WayFact,
  type WaySupport,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";

interface HelpView {
  readonly self: WorldPersonaId;
  readonly actor: WorldPersonaId | undefined;
  readonly visible: (person: Holder) => boolean;
  readonly name: (person: Holder) => string;
  readonly exit: (support: WaySupport) => string;
  readonly load: (id: string) => string;
  readonly tell: (text: string, direct: boolean, committed?: Holder) => void;
}

/** The same agreement may outlive the crossing. Compare its parties and task, not object identity. */
function sameTask(a: WaySupport, b: WaySupport) {
  return (
    a.by === b.by &&
    sameHolder(a.helper, b.helper) &&
    a.spaceId === b.spaceId &&
    a.exit === b.exit &&
    a.help === b.help &&
    a.forCharacterId === b.forCharacterId
  );
}

function task(one: WaySupport, exit: string) {
  switch (one.help) {
    case "leg-up":
      return "give a leg up at " + exit;
    case "steady":
      return "steady " + exit;
    case "hold-open":
      return "hold " + exit + " open";
  }
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Direct notices follow the parties even when one has just moved. */
export function helpChanges(
  before: WorldState,
  after: WorldState,
  fact: WayFact | undefined,
  event: WorldEvent | undefined,
  view: HelpView,
) {
  const { self, actor, visible, name, exit, load, tell } = view;
  const me = personaHolder(self);
  const mine = (one: Holder) => sameHolder(me, one);
  if (fact && fact.action !== "way-release") {
    const one = fact.support;
    const asker = personaHolder(one.by);
    const helper = one.helper;
    const asking = fact.action === "way-ask";
    const direct = asking ? mine(helper) : mine(asker);
    const witness = !mine(helper) && !mine(asker) && visible(helper) && visible(asker);
    const answer = one.agreed ? "agrees to" : "declines to";
    const job = task(one, exit(one));
    if (asking && (direct || witness))
      tell(sentence(`${name(asker)} asks ${name(helper)} to ${job}.`), direct);
    if ((!asking && (direct || witness)) || (asking && one.agreed && (witness || mine(asker))))
      tell(
        sentence(`${name(helper)} ${answer} ${job} for ${name(asker)}.`),
        !witness,
        one.agreed ? helper : undefined,
      );
  }
  if (before.waySupport !== after.waySupport)
    for (const one of before.waySupport ?? []) {
      const asker = personaHolder(one.by);
      if (!mine(asker) && !mine(one.helper)) continue;
      if (
        after.waySupport?.some(
          (next) => sameTask(one, next) && (next.agreed || next.reply === one.reply),
        )
      )
        continue;
      if (fact?.action === "way-answer" && sameTask(one, fact.support)) continue;
      const left = [asker, one.helper].find(
        (person) => standsIn(before, person, one.spaceId) && !standsIn(after, person, one.spaceId),
      );
      const job = task(one, exit(one));
      if (left) {
        tell(
          sentence(
            `${name(left)} ${mine(left) ? "leave" : "leaves"}. The ${one.agreed ? "help" : "request"} to ${job} has ended.`,
          ),
          true,
        );
      } else if (one.agreed) {
        const by = actor === one.by && event?.type !== "way.released" ? asker : one.helper;
        tell(
          sentence(`${name(by)} ${mine(by) ? "let" : "lets"} go. The help to ${job} has ended.`),
          true,
        );
      } else if (fact?.action === "way-answer" && fact.support.agreed) {
        tell(
          sentence(`${name(asker)} no longer ${mine(asker) ? "need" : "needs"} help to ${job}.`),
          true,
        );
      } else {
        tell(
          sentence(
            `${name(asker)} ${mine(asker) ? "withdraw" : "withdraws"} the request to ${job}.`,
          ),
          true,
        );
      }
    }
  if (before.lifts === after.lifts) return;
  for (const lift of before.lifts ?? []) {
    if (lift.up) continue;
    const room = findEntity(before.entities, lift.objectId)?.spaceId;
    if (!room) continue;
    const next = after.lifts?.find((one) => one.objectId === lift.objectId);
    for (const ask of lift.invitations ?? []) {
      if (!mine(ask.by) && !mine(ask.helper)) continue;
      if (
        next?.invitations?.some(
          (one) => one.revision === ask.revision && sameHolder(one.helper, ask.helper),
        )
      )
        continue;
      if (
        event?.type === "lift.answered" &&
        event.payload.objectId === lift.objectId &&
        sameHolder(event.payload.person, ask.helper)
      )
        continue;
      const left = [...lift.bearers, ask.helper].find((person) => !standsIn(after, person, room));
      const job = "lift " + load(lift.objectId);
      if (left)
        tell(
          sentence(
            `${name(left)} ${mine(left) ? "leave" : "leaves"}. The request to ${job} has ended.`,
          ),
          true,
        );
      else if (next?.up) tell(sentence(`The load is up. The request to ${job} has ended.`), true);
      else
        tell(
          sentence(
            `${name(ask.by)} ${mine(ask.by) ? "withdraw" : "withdraws"} the request to ${job}.`,
          ),
          true,
        );
    }
    if (!next && lift.bearers.length > 1 && lift.bearers.some(mine)) {
      const left = lift.bearers.find((person) => !standsIn(after, person, room));
      if (left)
        tell(
          sentence(
            `${name(left)} ${mine(left) ? "leave" : "leaves"}. The agreement to lift ${load(lift.objectId)} has ended.`,
          ),
          true,
        );
    }
  }
}
