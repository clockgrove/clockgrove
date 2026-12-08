import type { SelectionAction } from "../browser-protocol.js";
import type {
  AuthoringRisk,
  AuthoringSource,
  ChangesetAction,
  ChangesetAssumption,
  ChangesetRef,
  ChangesetTarget,
  ExpectedEffect,
} from "../changesets.js";
import type { ObjectId } from "../ids.js";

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
