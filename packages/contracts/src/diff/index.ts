import {
  type BrowserScope,
  decodeBrowserScope,
  type SelectionAction,
} from "../browser-protocol.js";
import type {
  AuthoringRisk,
  AuthoringSource,
  ChangesetAction,
  ChangesetAssumption,
  ChangesetRef,
  ChangesetTarget,
  ExpectedEffect,
} from "../changesets.js";
import {
  type ChangesetId,
  type CommandId,
  decodeOpaqueId,
  type ObjectId,
  type TimelineId,
} from "../ids.js";

import { ContractDecodeError, literal, literalVersion, record } from "../validation.js";

export interface PreviewIntentSummary {
  readonly intended: {
    readonly label: "intended";
    readonly changesetId: string;
    readonly changesetHash: string;
    readonly summary: string;
    readonly operations: readonly {
      readonly opId: string;
      readonly action: ChangesetAction;
      readonly target: ChangesetTarget | "resource" | "environment";
      readonly subject: ChangesetRef;
    }[];
  };
  readonly hypotheses: {
    readonly label: "hypothesis";
    readonly source: AuthoringSource;
    readonly assumptions: readonly ChangesetAssumption[];
    readonly expectedEffects: readonly ExpectedEffect[];
    readonly risks: readonly AuthoringRisk[];
  };
}

export type FirstPreviewDecisionChange = { readonly label: "consequence" } & (
  | { readonly status: "withheld" | "unchanged" }
  | {
      readonly status: "changed";
      readonly simulationTime: string;
      readonly actorId: ObjectId;
      /** A missing decision on this side of the comparison is null. */
      readonly control: SelectionAction | null;
      readonly preview: SelectionAction | null;
    }
);

/** One actor's first changed choice in two recorded, single-step runs of a parent's previews. */
export interface PreviewDecisionComparisonRequest {
  readonly scope: BrowserScope;
  readonly previewTimelineId: TimelineId;
  readonly controlTimelineId: TimelineId;
  readonly changesetId: ChangesetId;
  readonly actorId: ObjectId;
  readonly previewCommandId: CommandId;
  readonly controlCommandId: CommandId;
  readonly through: string;
}

export function decodePreviewDecisionComparison(value: unknown): PreviewDecisionComparisonRequest {
  const v = record(value, "comparison");
  const {
    version,
    section,
    previewTimelineId,
    controlTimelineId,
    changesetId,
    actorId,
    previewCommandId,
    controlCommandId,
    through,
    ...scope
  } = v;
  literalVersion(version, 1, "comparison.version");
  literal(section, ["first-decision"], "comparison.section");
  if (
    typeof through !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/u.test(through) ||
    BigInt(through) > 9223372036854775807n
  )
    throw new ContractDecodeError(
      "comparison.through",
      "expected a nonnegative PostgreSQL bigint time",
    );
  const result = {
    scope: decodeBrowserScope(scope),
    previewTimelineId: decodeOpaqueId(previewTimelineId, "TimelineId"),
    controlTimelineId: decodeOpaqueId(controlTimelineId, "TimelineId"),
    changesetId: decodeOpaqueId(changesetId, "ChangesetId"),
    actorId: decodeOpaqueId(actorId, "ObjectId"),
    previewCommandId: decodeOpaqueId(previewCommandId, "CommandId"),
    controlCommandId: decodeOpaqueId(controlCommandId, "CommandId"),
    through,
  };
  const encoder = new TextEncoder();
  for (const id of [
    ...Object.values(result.scope),
    result.previewTimelineId,
    result.controlTimelineId,
    result.changesetId,
    result.actorId,
    result.previewCommandId,
    result.controlCommandId,
  ])
    if (encoder.encode(id).length > 1024)
      throw new ContractDecodeError("comparison", "ID exceeds the journal bound");
  return result;
}

export type PreviewDecisionComparison =
  | FirstPreviewDecisionChange
  | { readonly label: "consequence"; readonly status: "unavailable" };
