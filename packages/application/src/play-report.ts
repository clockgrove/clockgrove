import { type CommandId, ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import { type VisitorIdentity, visitorKey } from "@clockgrove/domain";
import type { SkipChoice } from "./skip.js";
import type { TimelineClockPolicy } from "./timeline-clock.js";
import { isRecord } from "./visitor/reading.js";

export interface PlayReport {
  readonly player: string;
  readonly requestId?: CommandId;
  readonly changes: readonly { readonly act: string; readonly elapsedMs: bigint }[];
}

export function decodeReports(value: unknown): PlayReport[] {
  const bad = () => new ContractDecodeError("clockPolicy.reports", "invalid play report");
  if (!Array.isArray(value)) throw bad();
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      Object.keys(item).some((key) => !["player", "changes", "requestId"].includes(key)) ||
      typeof item.player !== "string" ||
      seen.has(item.player) ||
      !Array.isArray(item.changes)
    )
      throw bad();
    seen.add(item.player);
    const acts = new Set<string>();
    const changes = item.changes.map((change: unknown) => {
      if (
        !isRecord(change) ||
        Object.keys(change).length !== 2 ||
        typeof change.act !== "string" ||
        acts.has(change.act) ||
        typeof change.elapsedMs !== "bigint" ||
        change.elapsedMs <= 0n
      )
        throw bad();
      acts.add(change.act);
      return { act: change.act, elapsedMs: change.elapsedMs };
    });
    return {
      player: item.player,
      changes,
      ...("requestId" in item && { requestId: decodeOpaqueId(item.requestId, "CommandId") }),
    };
  });
}

function updated(clock: TimelineClockPolicy, reports: PlayReport[]): TimelineClockPolicy {
  const { reports: _old, ...rest } = clock;
  return reports.length ? { ...rest, reports } : rest;
}

/** Only the intervening commands of others count. Coalesce repeated causes for an absent player. */
export function reportPlay(
  clock: TimelineClockPolicy,
  now: bigint,
  roster: readonly VisitorIdentity[] | undefined,
  actor: VisitorIdentity,
  kind: string,
  resting?: readonly SkipChoice[],
) {
  if (!roster) return clock;
  const elapsed = clock.simulationAnchor - now;
  const previous = new Map(clock.reports?.map((r) => [r.player, r]));
  const released = new Map(resting?.map((vote) => [visitorKey(vote), vote.requestId]));
  const reports: PlayReport[] = [];
  const self = visitorKey(actor);
  for (const visitor of roster) {
    const player = visitorKey(visitor);
    if (player === self) continue;
    const prior = previous.get(player);
    const requestId = released.get(player) ?? prior?.requestId;
    const changes = new Map(prior?.changes.map((c) => [c.act, c.elapsedMs]));
    if (elapsed > 0n) {
      const act = clock.wait && !clock.wait.roused ? "wait" : kind;
      changes.set(act, (changes.get(act) ?? 0n) + elapsed);
    }
    if (changes.size || requestId)
      reports.push({
        player,
        ...(requestId && { requestId: decodeOpaqueId(requestId, "CommandId") }),
        changes: Array.from(changes, ([act, elapsedMs]) => ({ act, elapsedMs })),
      });
  }
  return updated(clock, reports);
}

/** No new visitor acts before catch-up. Deduct the unfinished part of the most recent wait. */
export function cutWait(clock: TimelineClockPolicy, unused: bigint) {
  if (!clock.reports) return clock;
  return updated(
    clock,
    clock.reports.flatMap(({ changes, ...report }) => {
      const kept = changes
        .map((c) => (c.act === "wait" ? { act: c.act, elapsedMs: c.elapsedMs - unused } : c))
        .filter((c) => c.elapsedMs > 0n);
      return kept.length || report.requestId ? [{ ...report, changes: kept }] : [];
    }),
  );
}
