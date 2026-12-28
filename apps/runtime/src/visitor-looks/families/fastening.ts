import {
  barRoles,
  consentDenial,
  containerOpen,
  decideFastening,
  fasteningAttempts,
  fasteningSense,
  livingDoor,
  substance,
  thingFasteningHold,
  visitorFact,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { livingLook } from "../../visitor-look.js";
import type { Look, LookFamily, OpenAct } from "../family.js";
import { peopleHere } from "../people.js";

declare module "../family.js" {
  interface LookFamilies {
    fastening: true;
  }
  interface LookFields {
    readonly fasteningActs: readonly OpenAct[];
  }
}

// Name a visible hold, but leave the choice of tools and materials to the player.
// Listing kinds for those choices keeps the menu linear even in a crowded room.
async function available(look: Look) {
  const {
    state,
    sight: { policy, observer, facts },
    view: { spaceId },
  } = look;
  const { lighting, shown, inView, ways: exits } = livingLook(look);
  const map = { ...policy, ...(facts && { facts }) };
  const sensing = fasteningSense(map, lighting.light !== "dark");
  const actions: OpenAct[] = [];
  function offer(
    target: string,
    hold: ReturnType<typeof livingDoor> | ReturnType<typeof thingFasteningHold>,
  ) {
    for (const kind of fasteningAttempts(map, lighting.light !== "dark", hold))
      actions.push({ kind, target });
  }
  if (sensing) for (const { name } of exits) offer(name, livingDoor(policy, state, spaceId, name));
  let brace = false;
  const boards = new Set<string>();
  const targets = new Set<string>();
  const tools = new Set<string>();
  const solid = new Set<string>();
  const damaged = new Set<string>();
  for (const [id, thing] of shown) {
    const item = visitorItemById(policy, id);
    if (state.elements?.things[id]?.ash || !item || thing.id !== visitorHandle(policy, item))
      continue;
    const { entity, held, loose } = inView.get(id)!;
    if (policy.carrying && visitorFact(map, id, "propulsion")) {
      if (loose || held) {
        const authority = {
          roles: look.roles ?? [],
          spaceDefinitions: look.sight.spaceDefinitions ?? [],
        };
        for (const { name: exit } of exits) {
          const action = { kind: "brace", objectId: thing.id, exit } as const;
          if (
            decideFastening(
              map,
              { state, possessions: look.sight.possessions },
              { ...observer, spaceId },
              action,
              authority,
            ).ok
          )
            actions.push(action);
        }
        if (containerOpen(policy.mobility, entity))
          actions.push({ kind: "put", containerId: thing.id });
      }
    } else if (held) brace = true;
    if (sensing) {
      offer(
        thing.id,
        thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id, state),
      );
      if (
        loose &&
        !policy.secretElements?.has(id) &&
        !consentDenial(map, state, { ...observer, spaceId }, [id])
      ) {
        const roles = barRoles(map, state, entity, held);
        if (roles?.board) boards.add(id);
        if (roles?.target) targets.add(id);
      }
    }
    if (policy.secretElements?.has(id)) continue;
    const matter = substance(map, entity);
    if (!matter) continue;
    solid.add(id);
    if (held) tools.add(id);
    if (
      matter.step === "marked" ||
      matter.step === "cracked" ||
      (entity.damage?.piece?.whole && !entity.damage.piece.heap)
    )
      damaged.add(id);
  }
  const pair = (a: Set<string>, b: Set<string>) =>
    a.size && b.size && (a.size > 1 || b.size > 1 || !b.has([...a][0]!));
  if (brace && exits.length) actions.push({ kind: "brace" });
  if (pair(boards, targets)) actions.push({ kind: "bar" });
  if (tools.size && policy.playerNeeds?.harmSteps?.blow && (await peopleHere(look, true)).length)
    actions.push({ kind: "strike" });
  if (pair(tools, solid)) actions.push({ kind: "hit" });
  if (pair(tools, damaged)) actions.push({ kind: "mend" });
  return actions;
}

export const fasteningLookFamily: LookFamily<"fastening"> = {
  id: "fastening",
  looks: [
    {
      order: 65,
      playerOnly: true,
      async show(look) {
        const fasteningActs = await available(look);
        return fasteningActs.length ? { fasteningActs } : {};
      },
    },
  ],
};
