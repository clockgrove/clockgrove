import type { SimTimeMs } from "@clockgrove/contracts";
import type { WorkPolicy, WorldBehaviorPolicy, WorldEntity, WorldState } from "@clockgrove/domain";
import { sensesOf, visitorsOf } from "../../visitor/bodies.js";
import { visitorDark } from "../../visitor/light.js";
import { residentUses } from "../../visitor/witnesses.js";
import type { ShopView } from "./buying.js";

/** Remember where relevant goods were seen. Only a new sighting or report can
 * supersede an empty shelf. A report carries no authority to take anything. */
export function workSites(
  state: WorldState,
  actor: WorldEntity,
  policy: WorldBehaviorPolicy,
  worker: WorkPolicy["residents"][number],
  time: SimTimeMs,
  perceived: (thing: WorldEntity) => boolean,
  evidence: readonly { targetObjectId: string; effectiveAt: SimTimeMs }[],
  map: ShopView["map"],
  reports: import("@clockgrove/domain").LearnedCognition["whereabouts"],
) {
  const sites = new Map(actor.workSites?.map((site) => [site.objectId, site]));
  const kinds = new Set<string>();
  for (const job of policy.utility!.work!.kinds) {
    if (!worker.tasks.includes(job.kind) || job.act !== "amount.make") continue;
    for (const item of policy.amounts?.recipes?.find((r) => r.id === job.recipeId)?.uses ?? [])
      kinds.add(item.kind);
  }
  const listings = new Map(policy.shops?.listings.map((row) => [row.stockId, row.actorId]));
  const declared = new Set(worker.supplyObjectIds);
  const sellers = new Set(worker.sellerObjectIds);
  const seen =
    !map ||
    (residentUses(map, actor, "sight") &&
      !visitorDark(map, actor.spaceId, state, sensesOf(visitorsOf(state), undefined)));
  const leads = reports?.filter(
    (r) => r.actorId === actor.objectId && r.effectiveAt <= time && r.value > 0,
  );
  const known = new Map<string, string>();
  const existing = new Set(state.entities.map((e) => e.objectId));
  for (const id of sites.keys()) if (!existing.has(id)) sites.delete(id);
  let changed = sites.size !== (actor.workSites?.length ?? 0);
  for (const thing of state.entities) {
    const { objectId: id, spaceId, resource } = thing;
    if (!resource) continue;
    const seller = listings.get(id);
    if (!seller && (!kinds.has(resource.kind) || thing.heldBy || thing.containment?.containerId))
      continue;
    const prior = sites.get(id);
    const local = actor.spaceId === spaceId;
    const named = seller ? sellers.has(seller) || sellers.has(id) : declared.has(id);
    const sight = local && seen && perceived(thing);
    const report = evidence.some(
      (e) =>
        (e.targetObjectId === id || e.targetObjectId === seller) &&
        (prior?.emptyAt === undefined || e.effectiveAt > prior.emptyAt),
    );
    const lead = leads?.find(
      (r) =>
        (r.thingId === id || r.thingId === seller) &&
        (prior?.emptyAt === undefined || r.effectiveAt > prior.emptyAt),
    );
    const there = lead && state.entities.find((e) => e.objectId === lead.placeId)?.spaceId;
    const learned = sight || (named && local) ? spaceId : (there ?? prior?.spaceId ?? spaceId);
    const missed = learned === actor.spaceId && !local;
    if (sight || (local && named && !seller) || report || there || missed) {
      const empty = missed || ((sight || (local && named)) && resource.quantity === 0);
      if (!prior || prior.spaceId !== learned || empty !== (prior.emptyAt !== undefined)) {
        sites.set(id, { objectId: id, spaceId: learned, ...(empty && { emptyAt: time }) });
        changed = true;
      }
    }
    const site = sites.get(id);
    if (site?.emptyAt === undefined && (named || site)) known.set(id, site?.spaceId ?? spaceId);
  }
  return { known, ...(changed && { update: [...sites.values()] }) };
}
