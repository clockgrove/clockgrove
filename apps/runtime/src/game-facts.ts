import {
  type BeliefRevisedPayload,
  beliefWords,
  type PerceptionRecordedPayload,
  type SoundCue,
} from "@clockgrove/contracts";
import {
  positionAt,
  type StancesPolicy,
  type WorldEvent,
  type WorldState,
  worldEventRole,
} from "@clockgrove/domain";
import {
  beliefPlaceMatches,
  type DoneDeed,
  deedIdOf,
  deedsOfEvent,
  isSomeone,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";

type Revision = { actor: string; belief: BeliefRevisedPayload };
export interface Evidence {
  revisions: Map<string, Revision[]>;
  witnesses: Map<string, { actor: string; sense: PerceptionRecordedPayload }[]>;
}

export interface Fact {
  id: string;
  actor: string;
  words: string;
  source: string;
  causes: string[];
  truth: boolean | null;
  said?: string;
  at?: string;
  status?: string;
  evidence?: string;
}
type Moment = {
  id: string;
  at: string;
  event: string;
  actor?: string;
  target?: string;
  witnesses: {
    actor: string;
    from: string;
    location?: string;
    frame: string;
    coordinates: string[];
    modality: string;
    detail: string;
    space: string;
  }[];
};

function truthOf(
  { proposition: { subject, relation, object }, deed }: BeliefRevisedPayload,
  state: WorldState,
  deeds: Map<string, DoneDeed>,
) {
  if (deed) {
    const done = deeds.get(subject);
    if (!done) return null;
    return (
      done.kind === relation &&
      (!deed.doer?.personId || deed.doer.personId === done.doerId) &&
      (!deed.thingId || deed.thingId === done.thingId) &&
      (!deed.ownerId || deed.ownerId === done.ownerId) &&
      (!deed.allowed || done.allowed === true) &&
      (!deed.part || done.part === true)
    );
  }
  const thing = state.entities.find((e) => e.objectId === subject);
  if (!thing) return null;
  switch (relation) {
    case "is-at": {
      const place = state.entities.find((e) => e.objectId === object);
      return place ? beliefPlaceMatches(thing, place) : thing.spaceId === object;
    }
    case "shelters":
      return thing.shelter !== undefined;
    case "relieves-hunger":
      return thing.resource?.kind === "food" && thing.resource.quantity > 0;
    case "relieves-thirst":
      return thing.resource?.kind === "water" && thing.resource.quantity > 0;
    default:
      return null;
  }
}

const key = (...parts: unknown[]) => JSON.stringify(parts);

/** Fold in journal order. Edges point to the evidence available then, never to a later revision. */
export function gameFacts(
  evidence: Evidence,
  policy: WorldPerceptionPolicy | undefined,
  stances: StancesPolicy | undefined,
) {
  const cast = new Set(policy?.actors);
  const facts: Fact[] = [];
  const moments: Moment[] = [];
  const latest = new Map<string, { id: string; belief: BeliefRevisedPayload }>();
  const revisions = new Map<string, string>();
  const deeds = new Map<string, DoneDeed>();
  const claims = stances?.subjects.flatMap((s) => s.facts.flatMap((f) => f.claims)) ?? [];
  for (const { actorId: actor, believes } of stances?.characters ?? []) {
    cast.add(actor);
    for (const claim of claims.filter((c) => believes.includes(c.id))) {
      const id = key(actor, claim.id);
      facts.push({
        actor,
        id,
        words: claim.says,
        source: "starting belief",
        truth: claim.true === true,
        causes: [],
      });
    }
  }
  const sounds = new Map<string, (SoundCue & { at: number })[]>();
  function hearing(id: string) {
    for (const { actor, sense } of evidence.witnesses.get(id) ?? []) {
      const heard = sense.perceived;
      if (sense.modality !== "sound" || !heard?.sound) continue;
      cast.add(actor);
      const list = sounds.get(actor) ?? [];
      list.push({ at: heard.simulationTime, ...heard.sound });
      sounds.set(actor, list);
    }
  }
  function record(
    eventId: string,
    event: WorldEvent,
    before: WorldState,
    state: WorldState,
    opening: boolean,
    evidenceId = eventId,
  ) {
    hearing(evidenceId);
    const actor = worldEventRole(event, "actor") ?? event.attribution.effectiveActorId;
    const target = worldEventRole(event, "target");
    const at = event.simulationTime.toString();
    const id = `event-${facts.length + 1}`;
    const momentId = `moment-${moments.length + 1}`;
    if (opening) {
      const witnesses = (evidence.witnesses.get(evidenceId) ?? []).flatMap(({ actor, sense }) => {
        const observer = state.entities.find((e) => e.objectId === actor);
        if (!sense.perceived || !observer) return [];
        cast.add(actor);
        return [
          {
            actor,
            from: observer.spaceId,
            frame: observer.pose.frameId,
            coordinates: (observer.movement?.status === "active"
              ? positionAt(observer.movement.segment, state.simulationTime)
              : observer.pose.coordinates
            ).map(String),
            ...(observer.locationId && { location: observer.locationId }),
            space: sense.perceived.spaceId,
            modality: sense.modality,
            detail: sense.detailLevel,
          },
        ];
      });
      moments.push({
        id: momentId,
        at,
        event: event.type,
        ...(actor && { actor }),
        ...(target && { target }),
        witnesses,
      });
    }
    for (const done of deedsOfEvent(before, event, policy?.ownership)) {
      deeds.set(deedIdOf(state.worldId, eventId, done.inside ? done.thingId : undefined), done);
    }
    if (event.type === "social.answered") {
      const { actorId, answers } = event.payload;
      cast.add(actorId);
      for (const answer of answers) {
        const believed = answer.believed;
        facts.push({
          actor: actorId,
          id: key(id, facts.length),
          words: believed.map((c) => c.says).join(" ") || "No stated belief",
          said: answer.said.words,
          at,
          source: answer.gave,
          truth: believed.length
            ? believed.every((c) => claims.some((a) => a.id === c.claimId && a.true))
            : null,
          causes: believed.map((c) => key(actorId, c.claimId)),
        });
      }
    }
    const telling =
      event.type === "social.told" || event.type === "social.taught" ? event.payload : undefined;
    if (telling && actor && cast.has(actor)) {
      const { subjectId, relation, placeId } = telling;
      const held = latest.get(key(actor, subjectId, relation));
      facts.push({
        id,
        actor,
        at,
        source: "testimony",
        words: held ? beliefWords(held.belief) : "No recorded belief",
        truth: held ? truthOf(held.belief, state, deeds) : null,
        said: `${subjectId} ${relation} ${placeId ?? telling.recipientId}`,
        causes: held ? [held.id] : [],
      });
    }
    for (const { actor: holder, belief } of evidence.revisions.get(evidenceId) ?? []) {
      cast.add(holder);
      const { subject, relation } = belief.proposition;
      const causes = new Set<string>();
      const previous = revisions.get(key(belief.beliefId, belief.revision - 1));
      if (previous) causes.add(previous);
      for (const premise of belief.guess?.from ?? []) {
        const parent = revisions.get(key(premise.beliefId, premise.revision));
        if (parent) causes.add(parent);
      }
      if (opening) causes.add(momentId);
      if (telling && actor && cast.has(actor)) causes.add(id);
      const revision = `belief-${facts.length + 1}`;
      revisions.set(key(belief.beliefId, belief.revision), revision);

      facts.push({
        id: revision,
        at,
        status: belief.status,
        evidence: belief.evidence,
        actor: holder,
        words: beliefWords(belief),
        truth: truthOf(belief, state, deeds),
        source: belief.guess
          ? "inference"
          : telling && actor && cast.has(actor)
            ? `told by ${actor}`
            : event.type,
        causes: [...causes],
      });
      latest.set(key(holder, subject, relation), { id: revision, belief });
    }
  }
  function view(state: WorldState) {
    for (const e of state.entities) if (isSomeone(e)) cast.add(e.objectId);
    const byActor = Map.groupBy(facts, (f) => f.actor);
    const characters = [...cast].map((actor) => ({
      actor,
      facts: byActor.get(actor) ?? [],
      ...(sounds.has(actor) && { sounds: [...sounds.get(actor)!] }),
    }));
    const words = characters
      .map(
        ({ actor, facts }) =>
          `${actor}: ${facts.map((f) => `Believed “${f.words}” (${f.source}, ${f.truth === null ? "truth unknown" : f.truth ? "true" : "false"}).${f.said ? ` Said “${f.said}”.` : ""}`).join(" ") || "No recorded beliefs."}`,
      )
      .join("\n");
    const opening = moments.map(
      (m) =>
        `At ${m.at}, ${m.actor ?? "the world"}: ${m.event}${m.target ? ` (${m.target})` : ""}. ${m.witnesses.map((w) => `${w.actor} noticed it by ${w.modality} from ${w.location ?? w.from}.`).join(" ")}`,
    );
    return { characters, moments: [...moments], words: [words, ...opening].join("\n") };
  }
  return { record, hearing, view };
}
