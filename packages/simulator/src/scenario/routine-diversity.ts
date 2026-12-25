import { ROUTINE_REPERTOIRE_KINDS, WORK_ACTION_KINDS } from "@clockgrove/domain";
import type { RoutineDiversityDeclaration } from "./document.js";

const KINDS: readonly string[] = [
  ...ROUTINE_REPERTOIRE_KINDS,
  ...WORK_ACTION_KINDS,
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
    readonly lastDecisionAt: bigint | null;
    readonly kinds: Readonly<Record<string, number>>;
  }[];
  readonly total: number;
  readonly distinctKinds: number;
  readonly distinctLastDecisionTimes: number;
}

/** Order-independent aggregates retain only declared actors and the closed action vocabulary. */
export class RoutineDiversity {
  private readonly actors: ReadonlyMap<string, { kinds: Map<string, number>; last: bigint | null }>;

  constructor(private readonly declaration: RoutineDiversityDeclaration) {
    this.actors = new Map(
      declaration.actorIds.map((id) => [id, { kinds: new Map<string, number>(), last: null }]),
    );
  }

  add(decision: RoutineDiversityDecision): void {
    const { from, to } = this.declaration;
    const time = decision.simulationTime;
    const actor = this.actors.get(decision.objectId);
    const kind = decision.selectedAction.kind;
    if (actor === undefined || time < from || time >= to || !KINDS.includes(kind)) return;
    actor.kinds.set(kind, (actor.kinds.get(kind) ?? 0) + 1);
    if (actor.last === null || time > actor.last) actor.last = time;
  }

  report(): RoutineDiversityReport {
    const kinds = new Set<string>();
    const actors = [...this.actors].map(([actorId, actor]) => {
      const entries = KINDS.flatMap((kind) => {
        const count = actor.kinds.get(kind);
        if (count === undefined) return [];
        kinds.add(kind);
        return [[kind, count] as const];
      });
      return {
        actorId,
        total: entries.reduce((sum, [, count]) => sum + count, 0),
        distinctKinds: entries.length,
        lastDecisionAt: actor.last,
        kinds: Object.fromEntries(entries),
      };
    });
    return {
      from: this.declaration.from,
      to: this.declaration.to,
      actors,
      total: actors.reduce((sum, actor) => sum + actor.total, 0),
      distinctKinds: kinds.size,
      distinctLastDecisionTimes: new Set(
        actors.flatMap((actor) => (actor.lastDecisionAt === null ? [] : [actor.lastDecisionAt])),
      ).size,
    };
  }
}
