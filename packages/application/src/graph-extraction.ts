import {
  decodeGraphExtractionProposals,
  type GraphExtractionProposal,
  type GraphExtractionSource,
} from "@clockgrove/contracts";

/** Pack-owned floors, in confidence basis points. */
export interface GraphExtractionPolicy {
  readonly extractor: string;
  readonly extractorVersion: string;
  readonly claimConfidenceFloor: number;
  readonly identityConfidenceFloor: number;
}

export interface GraphExtractionInput {
  readonly sourceHash: string;
  readonly pages: readonly { readonly page?: number; readonly text: string }[];
}

export interface GraphExtractionRecord {
  readonly status: "completed" | "unavailable";
  readonly proposals: readonly GraphExtractionProposal[];
  readonly acceptedClaimIds: readonly string[];
  readonly contradictions?: readonly {
    readonly proposalId: string;
    readonly evidenceEventId: string;
  }[];
}

export interface GraphExtractionPorts {
  /** A recorded successful output wins over a live model call, including during replay. */
  readonly recorded: () => Promise<GraphExtractionRecord | undefined>;
  readonly propose: (input: GraphExtractionInput) => Promise<unknown | undefined>;
  readonly contradictions?: (
    proposals: readonly GraphExtractionProposal[],
  ) => Promise<GraphExtractionRecord["contradictions"]>;
  /** Atomically journals output and persists the proposals using system world authority. */
  readonly commit: (record: GraphExtractionRecord) => Promise<void>;
}

/** Optional cognition: an unavailable route leaves the source usable and permits a later retry. */
export async function extractGraphProposals(
  input: GraphExtractionInput,
  policy: GraphExtractionPolicy,
  ports: GraphExtractionPorts,
): Promise<GraphExtractionRecord> {
  const previous = await ports.recorded();
  if (previous?.status === "completed") return previous;
  const value = await ports.propose(input);
  if (value === undefined) return { status: "unavailable", proposals: [], acceptedClaimIds: [] };
  const source: GraphExtractionSource = {
    sourceHash: input.sourceHash,
    extractor: policy.extractor,
    extractorVersion: policy.extractorVersion,
    pageByteLengths: new Map(
      input.pages.map(({ page, text }) => [page, new TextEncoder().encode(text).length]),
    ),
  };
  const proposals = await decodeGraphExtractionProposals(value, source);
  const contradictions = await ports.contradictions?.(proposals);
  const record: GraphExtractionRecord = {
    status: "completed",
    proposals,
    acceptedClaimIds: proposals
      .filter(
        (proposal) =>
          proposal.content.kind === "claim" && graphProposalMeetsPolicy(proposal, policy),
      )
      .map((proposal) => proposal.proposalId),
    ...(contradictions === undefined ? {} : { contradictions }),
  };
  await ports.commit(record);
  return record;
}

export function graphProposalMeetsPolicy(
  proposal: GraphExtractionProposal,
  policy: GraphExtractionPolicy,
): boolean {
  return (
    proposal.confidence >=
    (proposal.content.kind === "claim"
      ? policy.claimConfidenceFloor
      : policy.identityConfidenceFloor)
  );
}

export interface GraphExtractionScope {
  readonly authorization: import("./persistence.js").RuntimeAuthorizationContext;
  readonly tenantId: import("@clockgrove/contracts").TenantId;
  readonly worldId: import("@clockgrove/contracts").WorldId;
  readonly timelineId: import("@clockgrove/contracts").TimelineId;
  readonly spaceId: import("@clockgrove/contracts").SpaceId;
  readonly partitionId: import("@clockgrove/contracts").PartitionId;
  readonly streamId: import("@clockgrove/contracts").StreamId;
  readonly simulationTime: bigint;
  readonly privacyClass: import("@clockgrove/contracts").PrivacyClass;
  readonly sourceId: string;
}
