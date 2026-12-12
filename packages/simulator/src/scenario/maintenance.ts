import type {
  CognitiveEventDraft,
  ConsolidationManifest,
  ConsolidationManifestItem,
  ConsolidationPolicy,
  EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { decodeEpisodeRecorded } from "@clockgrove/contracts";
import {
  appendConsolidationMaintenance,
  CONSOLIDATION_PAGE,
  consolidationDrafts,
  consolidationJobId,
  consolidationOn,
  consolidationSlot,
  freezeConsolidationManifest,
} from "@clockgrove/kernel";

interface ActorEvidence {
  history: CognitiveEventDraft[];
  hidden: Set<string>;
  lastSlot?: number;
}

type Job = {
  readonly id: string;
  readonly actorId: string;
  readonly drafts: readonly CognitiveEventDraft[];
  readonly refusal?: "consolidation-manifest-changed" | "daily-budget-exhausted";
};

/** The simulator's private journal read for maintenance. Keep one overflow row, like PostgreSQL. */
export class ScenarioMaintenance {
  readonly #actors = new Map<string, ActorEvidence>();
  #day = -1;
  #reservation = 0;

  constructor(
    readonly policy: ConsolidationPolicy,
    readonly worldId: string,
    readonly timelineId: string,
    readonly beliefPolicyVersion: string,
    readonly onInvocation?: (id: string, actorId: string, time: number) => void,
  ) {}

  observe(draft: CognitiveEventDraft): void {
    if (
      !consolidationOn(this.policy, draft.actorId) ||
      !["EpisodeRecorded", "BeliefRevised", "EpisodeAccessibilityChanged"].includes(draft.type)
    )
      return;
    const evidence = this.#actors.get(draft.actorId) ?? { history: [], hidden: new Set<string>() };
    if (draft.type === "EpisodeAccessibilityChanged")
      evidence.hidden.add(String(draft.payload.episodeId));
    if (evidence.history.length <= this.policy.maxManifestItems) evidence.history.push(draft);
    this.#actors.set(draft.actorId, evidence);
  }

  accessibleEpisodes(actorId: string): EpisodeRecordedPayload[] {
    const actor = this.#actors.get(actorId);
    if (!actor) return [];
    return actor.history
      .filter((d) => d.type === "EpisodeRecorded" && !actor.hidden.has(String(d.payload.episodeId)))
      .map((d) => decodeEpisodeRecorded(d.payload));
  }

  settle(time: number, present: ReadonlySet<string>): Job[] {
    const jobs: Job[] = [];
    const slot = consolidationSlot(time, this.policy);
    const day = Math.floor(time / 86_400_000);
    if (day !== this.#day) {
      this.#day = day;
      this.#reservation = 0;
    }
    let opened = 0;
    for (const [actorId, evidence] of [...this.#actors.entries()].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      if (
        !present.has(actorId) ||
        evidence.lastSlot === slot ||
        !evidence.history.some((row) => row.type === "EpisodeRecorded")
      )
        continue;
      if (opened === CONSOLIDATION_PAGE) break;
      opened++;
      evidence.lastSlot = slot;
      const id = consolidationJobId(this.worldId, this.timelineId, actorId, slot);
      if (this.#reservation + this.policy.jobCeilingMicrousd > this.policy.dailyBudgetMicrousd) {
        jobs.push({ id, actorId, drafts: [], refusal: "daily-budget-exhausted" });
        continue;
      }
      this.#reservation += this.policy.jobCeilingMicrousd;
      if (evidence.history.length > this.policy.maxManifestItems) {
        jobs.push({ id, actorId, drafts: [], refusal: "consolidation-manifest-changed" });
        continue;
      }
      const items = new Map<string, ConsolidationManifestItem>();
      const sources: NonNullable<ConsolidationManifest["maintenance"]>["sources"][number][] = [];
      for (const row of evidence.history) {
        const simulationTime = Number(row.simulationTime);
        if (simulationTime > time) throw new RangeError("maintenance read found future evidence");
        const { eventId, payloadHash, payload } = row;
        sources.push({ eventId, payloadHash, payload, simulationTime });
        if (row.type === "EpisodeAccessibilityChanged") {
          items.delete(`episode:${payload.episodeId}`);
        } else {
          const kind = row.type === "BeliefRevised" ? "belief" : "episode";
          const id = String(kind === "belief" ? payload.beliefId : payload.episodeId);
          items.set(`${kind}:${id}`, {
            kind,
            id,
            eventId,
            payloadHash,
            simulationTime,
            revision: kind === "belief" ? Number(payload.revision) : 1,
          });
        }
      }
      const { manifest, manifestHash } = freezeConsolidationManifest(
        {
          consolidationId: id,
          worldId: this.worldId,
          timelineId: this.timelineId,
          actorId,
          slot,
          policyVersion: this.policy.policyVersion,
          beliefPolicyVersion: this.beliefPolicyVersion,
          modelVersion: "none",
          maintenance: { policy: this.policy, sources },
        },
        [...items.values()],
        this.policy.maxManifestItems,
      );
      this.onInvocation?.(id, actorId, time);
      const drafts = appendConsolidationMaintenance(
        manifest,
        time,
        consolidationDrafts(manifest, manifestHash, [], time, "none"),
      );
      if (drafts.some((draft) => draft.type !== "ConsolidationRecorded")) {
        for (const draft of drafts) this.observe(draft);
        jobs.push({ id, actorId, drafts });
      }
    }
    return jobs;
  }
}
