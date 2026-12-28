import { personaHolder } from "@clockgrove/domain";
import {
  barRoles,
  consentDenial,
  containerOpen,
  decideFastening,
  fasteningOptions,
  fasteningSense,
  type InView,
  livingDoor,
  mendingMaterials,
  substance,
  thingFasteningHold,
  tiredDenial,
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

// A look needs only one playable repair to list the kind. Ready acts bind every material.
async function available(look: Look) {
  const {
    state,
    sight: { policy, observer, facts },
    view: { spaceId },
  } = look;
  const { lighting, shown, inView, ways: exits } = livingLook(look);
  const map = {
    ...policy,
    spaceDefinitions: look.sight.spaceDefinitions ?? [],
    ...(facts && { facts }),
  };
  const sensing = fasteningSense(map, lighting.light !== "dark");
  const actions: OpenAct[] = [];
  const current = { state, possessions: look.sight.possessions };
  const visitor = {
    ...observer,
    spaceId,
    roles: look.roles ?? [],
    presentPersonas: look.sight.beside.map((b) => b.personaId),
  };
  const tired = tiredDenial(map, state, personaHolder(observer.personaId));
  const heldTools: { objectId: string; id: string }[] = [];
  for (const [objectId, thing] of shown) {
    if (inView.get(objectId)?.held && !state.elements?.things[objectId]?.ash)
      heldTools.push({ objectId, id: thing.id });
  }
  function offer(
    target: string,
    hold: ReturnType<typeof livingDoor> | ReturnType<typeof thingFasteningHold>,
  ) {
    for (const { action } of fasteningOptions(
      map,
      current,
      visitor,
      target,
      hold,
      lighting.light !== "dark",
      heldTools,
    )) {
      if (action.kind === "force" && tired) continue;
      actions.push(action);
    }
  }
  if (sensing) for (const { name } of exits) offer(name, livingDoor(policy, state, spaceId, name));
  let brace = false;
  const boards = new Set<string>();
  const targets = new Set<string>();
  const tools = new Set<string>();
  const solid = new Set<string>();
  const matterThings: InView[] = [];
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
    matterThings.push({ entity, held, loose });
  }
  const pair = (a: Set<string>, b: Set<string>) =>
    a.size && b.size && (a.size > 1 || b.size > 1 || !b.has([...a][0]!));
  if (brace && exits.length) actions.push({ kind: "brace" });
  if (pair(boards, targets)) actions.push({ kind: "bar" });
  if (tools.size && policy.playerNeeds?.harmSteps?.blow && (await peopleHere(look, true)).length)
    actions.push({ kind: "strike" });
  if (pair(tools, solid)) actions.push({ kind: "hit" });
  if (
    !tired &&
    matterThings.some(
      (tool) =>
        tool.held &&
        matterThings.some(
          (target) =>
            !mendingMaterials(
              map,
              current,
              visitor,
              tool.entity,
              target.entity,
              matterThings,
            ).next().done,
        ),
    )
  )
    actions.push({ kind: "mend" });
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
