import {
  AuthorizationRefusedError,
  departureOf,
  homeOf,
  placesPolicyOf,
  ReadingOrderError,
  type RuntimeAuthorizationContext,
  readingOrderPrefix,
  type StoredEvent,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import {
  JOURNAL_WINDOW,
  type JournalAttempt,
  type PostgreSqlClient,
  type PostgreSqlObjectHistoryReader,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import type { JournalEventRow, JournalPage } from "./journal-inspector.js";
import type { RuntimeScope } from "./types.js";

export type JournalCursor = readonly { spaceId: string; after: string; head: string }[];
export interface MergedRead {
  readonly limit: number;
  readonly cursor?: JournalCursor;
}

function invalid(): never {
  throw new ContractDecodeError("request.allPlaces", "invalid merged journal window");
}

export function decodeMerged(input: Record<string, unknown>): { merged?: MergedRead } {
  const { allPlaces, limit = JOURNAL_WINDOW, cursor } = input;
  if (allPlaces === undefined && input.limit === undefined && cursor === undefined) return {};
  if (
    allPlaces !== true ||
    input.beforeSequence !== undefined ||
    input.replayTo !== undefined ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > JOURNAL_WINDOW
  )
    invalid();
  if (cursor === undefined) return { merged: { limit } };
  if (!Array.isArray(cursor) || !cursor.length) invalid();
  const position = (v: unknown): v is string =>
    typeof v === "string" && /^(0|[1-9][0-9]{0,18})$/u.test(v);
  return {
    merged: {
      limit,
      cursor: cursor.map((value) => {
        if (!value || typeof value !== "object" || Object.keys(value).length !== 3) invalid();
        const { spaceId, after, head } = value;
        if (
          typeof spaceId !== "string" ||
          !position(after) ||
          !position(head) ||
          BigInt(after) > BigInt(head)
        )
          invalid();
        assertIdLengths([spaceId]);
        return { spaceId, after, head };
      }),
    },
  };
}

export async function journalPlaces(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  cut?: { packId: string; packVersion: string; packContentHash: string },
) {
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope,
    "policies",
    cut && { packId: cut.packId, packVersion: cut.packVersion, contentHash: cut.packContentHash },
  );
  const policy = placesPolicyOf(
    installed.resources.map(({ content, path }) => ({ bytes: content, path })),
    decodeResource,
  );
  return new Map(policy?.places?.map((place) => [homeOf(place), place.placeId]));
}

type Places = ReadonlyMap<string, string>;
export function journalRow(
  event: StoredEvent,
  spaceId: string,
  places: Places,
  takenBack: boolean,
  journalPosition: string,
): JournalEventRow {
  const departure = departureOf(event);
  return {
    journalPosition,
    placeId: places.get(spaceId) ?? spaceId,
    spaceId,
    partitionId: event.partitionId,
    eventId: event.eventId,
    type: event.type,
    partitionSequence: event.partitionSequence.toString(),
    simulationTime: event.simulationTime.toString(),
    recordedAt: event.recordedAt,
    privacyClass: event.privacyClass,
    commandId: event.commandId,
    causationId: event.causationId ?? null,
    effectiveActorId: event.attribution.effectiveActorId,
    causalRootActionId: event.attribution.causalRootActionId,
    ruleFiringId: event.ruleFiringId ?? null,
    decisionTraceId: event.decisionTraceId ?? null,
    ...(departure && { departure }),
    ...(takenBack && { takenBack: true as const }),
  };
}

/** At most `limit` of the attempts read, saying so when older ones were left out. */
export const attemptRows = (
  found: readonly JournalAttempt[],
  limit: number,
): Pick<JournalPage, "attempts" | "moreAttempts"> =>
  found.length
    ? {
        attempts: found.slice(0, limit),
        ...(found.length > limit && { moreAttempts: true as const }),
      }
    : {};

export async function mergedPage(
  reader: WorldAuthorizationPort | undefined,
  history: PostgreSqlObjectHistoryReader,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  places: Places,
  { limit, cursor }: MergedRead,
): Promise<JournalPage> {
  const heads = await history.worldHeads(authorization, scope);
  // Check every home before validating cursor positions against any of their heads.
  const callers = new Map<string, RuntimeAuthorizationContext>();
  for (const { spaceId } of heads) {
    let caller = authorization;
    if (spaceId !== scope.spaceId) {
      const member = await reader?.resolveWorld(authorization.principalId, { ...scope, spaceId });
      if (
        !member ||
        member.banned ||
        member.principalId !== authorization.principalId ||
        member.tenantId !== scope.tenantId ||
        member.worldId !== scope.worldId ||
        member.timelineId !== scope.timelineId ||
        member.spaceId !== spaceId ||
        !member.grants.some((grant) => grant === INSPECT_GRANT) ||
        !member.privacyCeiling.allowedCategories.includes("operator_evidence")
      )
        throw new AuthorizationRefusedError("place inspection refused");
      caller = { ...authorization, privacyCeiling: member.privacyCeiling };
    }
    callers.set(spaceId, caller);
  }
  if (!heads.length || (cursor && cursor.length !== heads.length)) invalid();

  const windows = [];
  const attempted: JournalAttempt[] = [];
  for (const [index, place] of heads.entries()) {
    const { spaceId, partitionId } = place;
    const saved = cursor?.[index];
    if (saved && (saved.spaceId !== spaceId || BigInt(saved.head) > place.head)) invalid();
    const head = saved ? BigInt(saved.head) : place.head;
    const after = saved ? BigInt(saved.after) : 0n;
    const partition = { ...scope, spaceId, partitionId };
    const caller = callers.get(spaceId)!;
    const through = after + BigInt(JOURNAL_WINDOW);
    const end = through < head ? through : head;
    const window = await place.history.read(caller, partition, end + 1n, after);
    windows.push({
      partition,
      caller,
      head,
      after,
      // A place read to its head on an earlier page has nothing new to say on this one.
      attempts: !saved || after < head ? { from: saved && after + 1n } : undefined,
      end,
      events: [...window.events].reverse(),
      takenBack: window.takenBack,
      history: place.history,
      positions: window.positions,
    });
  }

  // A cause outside the lookahead can still hold back an entire place. Hidden causes never do.
  const records = windows.map((w) => w.events);
  const causes = records.flatMap((events) =>
    events.flatMap((e) => (e.causationId ? [e.causationId] : [])),
  );
  const later = new Set<string>();
  for (const w of windows)
    for (const id of await w.history.laterCauses(w.caller, w.partition, w.end, w.head, causes))
      later.add(id);

  const byPartition = new Map(windows.map((w) => [w.partition.partitionId, w]));
  const events: JournalEventRow[] = [];
  // If a window runs out, its unseen successor might precede every other candidate.
  const exhausted = (w: { after: bigint; end: bigint; head: bigint }) =>
    w.after === w.end && w.end < w.head;
  for (const w of windows) if (!w.events.length) w.after = w.end;
  if (!windows.some(exhausted)) {
    for (const event of readingOrderPrefix(records, later)) {
      const w = byPartition.get(event.partitionId)!;
      events.push(
        journalRow(
          event,
          w.partition.spaceId,
          places,
          w.takenBack.has(event),
          w.positions.get(event)!,
        ),
      );
      w.after = event === w.events.at(-1) ? w.end : event.partitionSequence;
      if (events.length === limit || exhausted(w)) break;
    }
    if (!events.length && windows.some((w) => w.after < w.head))
      throw new ReadingOrderError("no readable next event");
  }
  for (const { attempts, history, caller, partition, after, head } of windows)
    if (attempts)
      attempted.push(
        ...(await history.attempts(caller, partition, {
          from: attempts.from,
          before: after < head ? after + 1n : undefined,
          limit,
        })),
      );
  attempted.sort((a, b) => (a.decidedAt < b.decidedAt ? 1 : a.decidedAt > b.decidedAt ? -1 : 0));
  const { attempts = [], ...more } = attemptRows(attempted, limit);
  return {
    schemaVersion: 1,
    ...(attempts.length && { attempts: attempts.toReversed(), ...more }),
    journalHead: String(windows.reduce((sum, w) => sum + w.head, 0n)),
    beforeSequence: null,
    events,
    cursor: windows.some((w) => w.after < w.head)
      ? windows.map(({ partition, after, head }) => ({
          spaceId: partition.spaceId,
          after: String(after),
          head: String(head),
        }))
      : null,
  };
}
