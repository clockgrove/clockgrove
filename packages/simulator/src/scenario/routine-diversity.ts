import { ROUTINE_REPERTOIRE_KINDS } from "@clockgrove/domain";
import type { RoutineDiversityDeclaration } from "./document.js";

const KINDS: readonly string[] = [
  ...ROUTINE_REPERTOIRE_KINDS,
  "stay",
  "seek-food",
  "seek-water",
  "seek-shelter",
].sort();

export interface RoutineDiversityDecision {
  readonly objectId: string;
  readonly simulationTime: bigint;
  readonly selectedAction: { readonly kind: string };
}

export interface RoutineDiversityReport {
  readonly from: bigint;
  readonly to: bigint;
  readonly actors: readonly {
    readonly actorId: string;
    readonly total: number;
    readonly distinctKinds: number;
    readonly kinds: Readonly<Record<string, number>>;
  }[];
  readonly total: number;
  readonly distinctKinds: number;
  readonly distinctDecisionTimes: number;
}

/** Feed committed routine drafts in chronological order; storage depends only on declared actors. */
export class RoutineDiversity {
  private readonly actors: ReadonlyMap<string, Map<string, number>>;
  private lastTime: bigint | undefined;
  private distinctDecisionTimes = 0;

  constructor(private readonly declaration: RoutineDiversityDeclaration) {
    this.actors = new Map(declaration.actorIds.map((id) => [id, new Map<string, number>()]));
  }

  add(decision: RoutineDiversityDecision): void {
    const { from, to } = this.declaration;
    const time = decision.simulationTime;
    const actor = this.actors.get(decision.objectId);
    const kind = decision.selectedAction.kind;
    if (actor === undefined || time < from || time >= to || !KINDS.includes(kind)) return;
    actor.set(kind, (actor.get(kind) ?? 0) + 1);
    if (this.lastTime !== time) this.distinctDecisionTimes += 1;
    this.lastTime = time;
  }

  report(): RoutineDiversityReport {
    const kinds = new Set<string>();
    const actors = [...this.actors].map(([actorId, counts]) => {
      const entries = KINDS.flatMap((kind) => {
        const count = counts.get(kind);
        if (count === undefined) return [];
        kinds.add(kind);
        return [[kind, count] as const];
      });
      return {
        actorId,
        total: entries.reduce((sum, [, count]) => sum + count, 0),
        distinctKinds: entries.length,
        kinds: Object.fromEntries(entries),
      };
    });
    return {
      from: this.declaration.from,
      to: this.declaration.to,
      actors,
      total: actors.reduce((sum, actor) => sum + actor.total, 0),
      distinctKinds: kinds.size,
      distinctDecisionTimes: this.distinctDecisionTimes,
    };
  }
}
