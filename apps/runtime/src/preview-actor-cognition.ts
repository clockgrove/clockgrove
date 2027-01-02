import {
  BranchRefusedError,
  canonicalBytes,
  type DecisionCognitionRead,
  decodeCanonicalNode,
  type ForkPartitionHead,
  InspectionIntegrityError,
  retainedTraces,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type CommandId,
  type ComparedActorCognition,
  type ComparedCognitionKind,
  type ComparedCognitionRead,
  type ObjectId,
  PREVIEW_METRICS_LIMITS,
} from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import { canonicalSerialize, sha256Hex } from "@clockgrove/kernel";
import type { PostgreSqlClient } from "@clockgrove/persistence";

type Input = { actorId: ObjectId; through: string };
type Step = { scope: BrowserScope; advance: { commandId: CommandId }; delta: unknown };
type Observed = {
  time: bigint;
  ordinal: number;
  belief: ComparedCognitionRead[];
  memory: ComparedCognitionRead[];
};
type ReadRow = { draft_index: number; document: unknown; reads_hash: string };
const unavailable = { label: "consequence", status: "unavailable" } as const;

async function recordedActorReads(
  db: PostgreSqlClient,
  input: Input,
  head: ForkPartitionHead,
  step: Step,
) {
  const commandId = step.advance.commandId;
  const trace = retainedTraces(commandId, { projectionDelta: step.delta });
  if (trace.status !== "available") return;
  const drafts = decodeCanonicalNode(trace.drafts) as readonly {
    kind: string;
    decision: DecisionTrace;
  }[];
  const expected = new Map<number, DecisionTrace>();
  const named = (d: DecisionTrace) => [
    ...d.beliefRefs.map((ref) => ({ kind: "belief", ref })),
    ...d.memoryRefs.map((ref) => ({ kind: "memory", ref })),
  ];
  for (const [index, draft] of drafts.entries()) {
    if (draft.decision.objectId !== input.actorId) continue;
    if (
      draft.kind !== "routine" ||
      !Array.isArray(draft.decision.beliefRefs) ||
      !Array.isArray(draft.decision.memoryRefs)
    )
      return;
    if (
      draft.decision.simulationTime < BigInt(head.simulationTime) ||
      draft.decision.simulationTime > BigInt(input.through)
    )
      throw new InspectionIntegrityError(commandId, "traces");
    expected.set(index, draft.decision);
  }
  if (expected.size === 0) return;
  const { tenantId, timelineId } = step.scope;
  const result = await db.query(
    `WITH evidence AS (
    SELECT draft_index,document,reads_hash FROM clockgrove.decision_cognition_reads
    WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND command_id=$4 AND object_id=$5
      AND privacy_class='private_cognition' AND draft_index=ANY($6::integer[])
    ) SELECT draft_index,reads_hash,CASE WHEN sum(octet_length(document::text)) OVER ()<=$7 THEN document END AS document FROM evidence`,
    [
      tenantId,
      timelineId,
      head.partitionId,
      commandId,
      input.actorId,
      [...expected.keys()],
      PREVIEW_METRICS_LIMITS.documentBytes,
    ],
  );
  const evidence = new Map((result.rows as ReadRow[]).map((row) => [row.draft_index, row]));
  const observed: Observed[] = [];
  const ordinals = new Map<bigint, number>();
  for (const [index, decision] of expected) {
    const time = decision.simulationTime,
      ordinal = ordinals.get(time) ?? 0;
    ordinals.set(time, ordinal + 1);
    const entry: Observed = { time, ordinal, belief: [], memory: [] };
    const row = evidence.get(index);
    if (!row) {
      if (decision.beliefRefs.length || decision.memoryRefs.length) return;
    } else {
      if (!row.document) throw new BranchRefusedError("compare_too_large");
      const record = decodeCanonicalNode(row.document) as {
        kind: string;
        version: number;
        objectId: string;
        inputRevision: bigint;
        simulationTime: bigint;
        reads: DecisionCognitionRead[];
      };
      if (
        sha256Hex(canonicalBytes(record)) !== row.reads_hash ||
        record.kind !== "clockgrove.decision-cognition-reads" ||
        record.version !== 1 ||
        record.objectId !== input.actorId ||
        record.inputRevision !== decision.inputRevision ||
        record.simulationTime !== time ||
        !Array.isArray(record.reads)
      )
        throw new InspectionIntegrityError(commandId, "traces");
      const keys = (v: { kind: string; ref: string }[]) =>
        v.map((r) => JSON.stringify([r.kind, r.ref])).sort();
      if (canonicalSerialize(keys(record.reads)) !== canonicalSerialize(keys(named(decision))))
        throw new InspectionIntegrityError(commandId, "traces");
      for (const r of [...record.reads].sort((a, b) =>
        a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0,
      )) {
        if (
          typeof r.ref !== "string" ||
          ("targetObjectId" in r &&
            (typeof r.targetObjectId !== "string" ||
              !Number.isSafeInteger(r.value) ||
              typeof r.effectiveAt !== "bigint"))
        )
          throw new InspectionIntegrityError(commandId, "traces");
        entry[r.kind].push(
          "targetObjectId" in r
            ? {
                ref: r.ref,
                targetObjectId: r.targetObjectId,
                value: r.value,
                effectiveAt: String(r.effectiveAt),
              }
            : { ref: r.ref },
        );
      }
    }
    observed.push(entry);
  }
  return observed;
}

function compareKind(
  kind: "belief" | "memory",
  left: Observed[],
  right: Observed[],
): ComparedCognitionKind {
  const groups = new Map<
    string,
    {
      time: bigint;
      ordinal: number;
      control: ComparedCognitionRead[] | null;
      preview: ComparedCognitionRead[] | null;
    }
  >();
  for (const [side, observed] of [
    ["control", left],
    ["preview", right],
  ] as const) {
    for (const entry of observed) {
      const key = `${entry.time}/${entry.ordinal}`;
      const group = groups.get(key) ?? {
        time: entry.time,
        ordinal: entry.ordinal,
        control: null,
        preview: null,
      };
      group[side] = entry[kind];
      groups.set(key, group);
    }
  }
  for (const g of [...groups.values()].sort((a, b) =>
    a.time < b.time ? -1 : a.time > b.time ? 1 : a.ordinal - b.ordinal,
  )) {
    if (
      (g.control?.length || g.preview?.length) &&
      canonicalSerialize(g.control) !== canonicalSerialize(g.preview)
    )
      return {
        status: "changed",
        simulationTime: String(g.time),
        ordinal: g.ordinal,
        control: g.control,
        preview: g.preview,
      };
  }
  return { status: "unchanged" };
}

export async function compareActorCognition(
  db: PostgreSqlClient,
  input: Input,
  head: ForkPartitionHead,
  left: Step,
  right: Step,
) {
  const control = await recordedActorReads(db, input, head, left);
  if (!control) return unavailable;
  const preview = await recordedActorReads(db, input, head, right);
  if (!preview) return unavailable;
  const beliefs = compareKind("belief", control, preview),
    memories = compareKind("memory", control, preview);
  return {
    label: "consequence",
    section: "actor-cognition",
    source: "recorded-decision-reads",
    status: beliefs.status === "changed" || memories.status === "changed" ? "changed" : "unchanged",
    actorId: input.actorId,
    through: input.through,
    beliefs,
    memories,
  } satisfies ComparedActorCognition;
}
