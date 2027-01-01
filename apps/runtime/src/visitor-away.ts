import {
  decodeCanonicalNode,
  plainValue,
  VISITOR_REFEREE,
  VISITOR_TRANSITION,
  type VisitorRefereePayload,
} from "@clockgrove/application";
import { sentenceName } from "@clockgrove/contracts";
import { claimOn, ownerOf, owns, type WorldEvent } from "@clockgrove/domain";
import { type DamageEffects, knownVisitorItem, visitorItemById } from "@clockgrove/kernel";
import { playerStays, withClientTransaction } from "@clockgrove/persistence";
import { lapseNotice, reportTime } from "@clockgrove/simulator";
import { tradeSideWords } from "./scene-trades.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { awayPlots, behaviorPolicy } from "./visitor-plot.js";

/** Decision: as many lines as a plot's report answers. */
const MAX_LINES = 64;
/** Decision: the events of what is theirs that one query reads; the next page follows until none is left. */
const PAGE_EVENTS = 4096;

/** What a returning player is told of what is theirs. */
export interface AwayAccount {
  /** World milliseconds of the last thing they did before they were gone. */
  readonly since: string;
  readonly lines: readonly string[];
}

type Place = Pick<SightedRead, "head" | "state"> & {
  readonly scope: SightedRead["visitor"];
};
type Line = { readonly at: bigint; readonly text: string };

const scoped = `tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=stay.part
  AND partition_sequence<=stay.head`;
const atHead = ({ scope, head }: Place) => ({ part: scope.partitionId, head: String(head) });

async function lastActs({ client, authorization, visitor }: SightedRead, places: Place[]) {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT stay.part, act.* FROM jsonb_to_recordset($4) stay(part text, head bigint, member text, persona text)
     CROSS JOIN LATERAL (
       SELECT simulation_time::text AS at, partition_sequence::text AS sequence
       FROM clockgrove.events WHERE ${scoped}
       AND partition_sequence>=coalesce((SELECT min(partition_sequence) FROM clockgrove.events
         WHERE ${scoped} AND principal_id=$5 AND event_type='${VISITOR_TRANSITION}'),0)
       AND principal_id=$5 AND attribution->>'worldMembershipId'=stay.member
       AND attribution->>'personaId'=stay.persona AND NOT payload ? 'kernelEvent'
       AND NOT (event_type='${VISITOR_TRANSITION}' AND payload->>'kind'='joined')
       ORDER BY partition_sequence DESC LIMIT 1
     ) act`,
      [
        visitor.tenantId,
        visitor.worldId,
        visitor.timelineId,
        JSON.stringify(
          places.map((place) => ({
            ...atHead(place),
            member: place.scope.worldMembershipId,
            persona: place.scope.personaId,
          })),
        ),
        authorization.principalId,
      ],
    ),
  );
  return new Map(
    (rows as { part: string; at: string; sequence: string }[]).map((row) => [
      row.part,
      { at: BigInt(row.at), sequence: BigInt(row.sequence) },
    ]),
  );
}

interface Window {
  readonly after: string;
  readonly types: readonly string[];
  readonly ids: readonly string[];
  readonly acts: boolean;
}

/** Advance every unfinished place by one page, preserving the page bound per place. */
async function changes(
  read: SightedRead,
  places: Place[],
  acts: Awaited<ReturnType<typeof lastActs>>,
  since: bigint,
) {
  const { client, authorization, visitor } = read;
  const reports = places.map((place) => {
    const act = acts.get(place.scope.partitionId);
    const lines = happened(read, place, act?.at === since ? act : { at: since });
    return { place, lines, next: lines.next() };
  });
  for (;;) {
    const windows = reports.flatMap(({ place, next }) =>
      next.done ? [] : [{ ...atHead(place), ...next.value }],
    );
    if (!windows.length) break;
    const { rows } = await withClientTransaction(client, { authorization }, () =>
      client.query(
        `SELECT stay.part, change.* FROM jsonb_to_recordset($4)
        stay(part text,head bigint,after bigint,types text[],ids text[],acts boolean)
       CROSS JOIN LATERAL (
          SELECT event_type, partition_sequence AS seq, partition_sequence::text AS sequence, simulation_time::text AS at, payload,
                attribution->>'personaId' AS persona FROM clockgrove.events
          WHERE ${scoped} AND simulation_time>=$5::bigint AND partition_sequence>stay.after
            AND (event_type=ANY(stay.types) AND payload ? 'kernelEvent'
              OR stay.acts AND (payload ?| ARRAY['damage','condition'] OR event_type='${VISITOR_REFEREE}'))
            AND EXISTS (SELECT 1 FROM unnest(stay.ids) AS id
                  WHERE position(to_json(id)::text IN payload::text)>0)
          ORDER BY partition_sequence LIMIT ${PAGE_EVENTS}
       ) change ORDER BY stay.part,change.seq`,
        [
          visitor.tenantId,
          visitor.worldId,
          visitor.timelineId,
          JSON.stringify(windows),
          String(since),
        ],
      ),
    );
    const pages = Map.groupBy(rows as (Row & { part: string })[], (row) => row.part);
    for (const report of reports)
      if (!report.next.done)
        report.next = report.lines.next(pages.get(report.place.scope.partitionId) ?? []);
  }
  return reports.flatMap(({ next }) => (next.done ? next.value : []));
}

interface Row {
  readonly sequence: string;
  readonly event_type: string;
  readonly at: string;
  readonly persona: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** The changes of a thing's condition or fire that one event records, never its other effects. */
function changesOf({ event_type: type, payload }: Row, kernel: WorldEvent | undefined) {
  if (kernel?.type === "elements.changed")
    return kernel.payload.changes.flatMap((one) =>
      one.kind === "caught" || one.kind === "put-out" || one.kind === "burned"
        ? [{ id: one.objectId, became: FIRE[one.kind] }]
        : [],
    );
  if (kernel?.type === "structure.damaged")
    return ((kernel.payload.damage as DamageEffects | undefined)?.changes ?? []).map(condition);
  if (kernel) return [];
  if (payload.damage)
    return (decodeCanonicalNode(payload.damage) as unknown as DamageEffects).changes.map(condition);
  const struck =
    type === VISITOR_REFEREE
      ? (payload as unknown as VisitorRefereePayload).effect.transition
      : (payload as { targetId?: string; condition?: { broken?: boolean; mark?: number } });
  return struck?.targetId && (struck.condition?.broken || struck.condition?.mark)
    ? [{ id: struck.targetId, became: struck.condition.broken ? "is broken" : "is marked" }]
    : [];
}
const FIRE = { caught: "caught fire", "put-out": "went out", burned: "burned to ash" } as const;
const condition = ({ objectId, to }: { readonly objectId: string; readonly to: string }) => ({
  id: objectId,
  became: to === "fallen" ? "has fallen" : `is ${to}`,
});

/** What happened in one place to what is the player's, after `since`. */
function* happened(
  read: SightedRead,
  place: Place,
  since: { readonly at: bigint; readonly sequence?: bigint },
): Generator<Window, Line[], Row[]> {
  const { authorization, installed, sight, resources, person } = read;
  const { state, scope } = place;
  const { personaId } = scope;
  const { policy } = installed;
  const me = { kind: "persona", personaId } as const;
  const actor = { ...scope, principalId: authorization.principalId };
  const mine = new Set<string>();
  for (const { objectId } of state.entities) {
    const found = ownerOf(state, policy.ownership, objectId);
    if (
      found?.owner &&
      found.on === objectId &&
      owns(state, policy.ownership, found.owner, me, actor)
    )
      mine.add(objectId);
  }
  for (const { source, thing } of state.breaks ?? []) {
    const owner = thing.ownership?.owner;
    if (owner?.kind === "persona" && owner.personaId === personaId) mine.add(source);
  }
  function* events(
    types: readonly string[],
    ids: readonly string[],
    acts: boolean,
    consume: (entry: { row: Row; kernel: WorldEvent | undefined }) => void,
  ) {
    let after = String(since.sequence ?? -1n);
    for (;;) {
      const page: Row[] = yield { after, types, ids, acts };
      for (const row of page)
        consume({
          row,
          kernel: row.payload.kernelEvent
            ? (plainValue(decodeCanonicalNode(row.payload.kernelEvent)) as WorldEvent)
            : undefined,
        });
      if (page.length < PAGE_EVENTS) return;
      after = page.at(-1)!.sequence;
    }
  }
  const nameOf = (id: string, initial = false) => {
    const item = visitorItemById(sight.policy, id);
    const known = item && knownVisitorItem(sight.policy, sight.observer, item);
    return known && sentenceName(known, initial);
  };
  const behavior = behaviorPolicy(resources);
  const lines: Line[] = [];
  // Once a claim lapsed, what happens to the thing is no longer theirs to know.
  const lost = new Map<string, bigint>();
  yield* events(["claim.lapsed", "shop.paid"], [personaId], false, ({ row, kernel }) => {
    if (kernel?.type === "shop.paid") {
      const sale = kernel.payload;
      if (sale.purpose !== "sale" || sale.stallOwnerId !== personaId) return;
      const buyer = sale.witnesses?.length && nameOf(sale.actorId);
      const amount = ({ fromObjectId: objectId, kind, quantity }: typeof sale.money) =>
        tradeSideWords({ objectId, kind, quantity }, behavior, nameOf);
      lines.push({
        at: kernel.simulationTime,
        text: `Your stall sold ${amount(sale.goods)}${buyer ? ` to ${buyer}` : ""} for ${amount(sale.money)}.`,
      });
      return;
    }
    if (kernel?.type !== "claim.lapsed") return;
    const lapsed = kernel.payload;
    if (!lapsed.holders.includes(personaId)) return;
    if (lapsed.place === "thing") {
      if (!mine.has(lapsed.objectId)) lost.set(lapsed.objectId, BigInt(row.at));
      mine.add(lapsed.objectId);
    }
    const space =
      lapsed.place === "space" && sight.policy.spaces.find(({ id }) => id === lapsed.spaceId);
    const name =
      lapsed.place === "thing"
        ? nameOf(lapsed.objectId)
        : lapsed.place === "plot"
          ? behavior?.plots?.entries.find(({ id }) => id === lapsed.plotId)?.name
          : space && sentenceName(space);
    lines.push({
      at: kernel.simulationTime,
      text: `Your claim on ${name || "something"} lapsed. It was last tended on ${reportTime(lapsed.tendedAt)}.`,
    });
  });
  const theirs = (id: string, at: bigint) => mine.has(id) && at <= (lost.get(id) ?? at);
  const used = new Map<string, { at: bigint; amount: number; kind: string }>();
  if (mine.size)
    yield* events(
      ["elements.changed", "structure.damaged", "lifecycle.died", "resource.consumed"],
      [...mine],
      true,
      ({ row, kernel }) => {
        const at = BigInt(row.at);
        if (kernel?.type === "resource.consumed" && theirs(kernel.payload.objectId, at)) {
          const { objectId, quantity, kind } = kernel.payload;
          used.set(objectId, { at, amount: (used.get(objectId)?.amount ?? 0) + quantity, kind });
        }
        if (kernel?.type === "lifecycle.died" && theirs(kernel.payload.objectId, at))
          lines.push({
            at,
            text: `${nameOf(kernel.payload.objectId, true) ?? "Someone of yours"} died.`,
          });
        const { asked } = row.payload as { asked?: string };
        const doer = kernel
          ? undefined
          : asked
            ? (nameOf(asked, true) ?? "Someone")
            : row.persona && person(row.persona).name;
        for (const { id, became } of changesOf(row, kernel))
          if (theirs(id, at))
            lines.push({
              at,
              text: `${nameOf(id, true) ?? "Something of yours"} ${became}.${doer ? ` ${doer} did it.` : ""}`,
            });
      },
    );
  for (const [id, { at, amount, kind }] of used)
    lines.push({
      at,
      text: `${amount} ${kind} was used from ${nameOf(id) ?? "something of yours"}.`,
    });
  const now = state.simulationTime;
  for (const id of mine) {
    const claim = claimOn(state, "thing", id);
    const due = claim && lapseNotice(claim, nameOf(id) ?? "something", now);
    if (due) lines.push({ at: now, text: due });
  }
  return lines;
}

/**
 * What happened to the player's own things, plots and people since the last thing they did, for
 * someone who came back. Title to a thing already opens its record of damage (docs/protocols/notebook.md),
 * so this tells no more than its owner may read: never who moved it, or what was said of it.
 */
export async function readVisitorAway(read: SightedRead): Promise<AwayAccount | undefined> {
  const { client, authorization, visitor, resources, reader, scope } = read;
  const places: Place[] = [{ scope: visitor, head: read.head, state: read.state }];
  if (behaviorPolicy(resources)?.places) {
    const seen = new Set([visitor.partitionId]);
    const stays = await playerStays(client, authorization, visitor);
    const spaces = new Set(stays.map((stay) => stay.spaceId));
    spaces.delete(visitor.spaceId);
    const states = await reader.stayStates(authorization, scope, [...spaces]);
    for (const { spaceId, personaId, worldMembershipId } of stays) {
      if (spaceId === visitor.spaceId) continue;
      const stored = states.get(spaceId);
      if (!stored) throw new Error("Missing visited place");
      if (seen.has(stored.partitionId)) continue;
      seen.add(stored.partitionId);
      places.push({
        scope: {
          ...visitor,
          spaceId,
          personaId,
          worldMembershipId,
          partitionId: stored.partitionId,
        },
        head: stored.coveredHeadSequence,
        state: stored.document.state,
      });
    }
  }
  const acts = await lastActs(read, places);
  const since = [...acts.values()].reduce<bigint | undefined>(
    (last, act) => (act && (last === undefined || act.at > last) ? act.at : last),
    undefined,
  );
  if (since === undefined) return undefined;
  const found = await changes(read, places, acts, since);
  const plots = await awayPlots(
    client,
    places.map((place) => ({
      ...read,
      ...place,
      personaId: place.scope.personaId,
      personaName: (id) => read.person(id).name,
    })),
    String(since),
  );
  const lines = [
    ...found
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      .map(({ at, text }) => `${reportTime(at)} ${text}`),
    ...plots,
  ].slice(-MAX_LINES);
  return lines.length ? { since: since.toString(), lines } : undefined;
}
