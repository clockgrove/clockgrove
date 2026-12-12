import type { ForkResult } from "@clockgrove/application";
import { expect } from "vitest";
import type { JournalPage } from "../../src/journal-inspector.js";
import { forkAsFixtureMember } from "./fork.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { verifyBranchAsMember } from "./scenario-obligations.js";

export async function northStarPreview(
  owner: NativeWorldOwner,
  credential = "outsider-session-token",
  prepared?: (cut: ForkResult) => void,
) {
  const journal = await owner.request(
    "/v1/runtime/journal",
    { schemaVersion: 1, ...owner.scope },
    credential,
  );
  expect(journal.status, JSON.stringify(journal.body)).toBe(200);
  const { events, journalHead } = journal.body as JournalPage;
  const selected = events.find((event) => event.partitionSequence === journalHead);
  if (!selected) throw new Error("Inspector could not select the live head");
  // A fork takes a live barrier. Refuse a cut that moved after event selection.
  const cut = await forkAsFixtureMember(owner, `north-star-counterfactual-${journalHead}`);
  const { branchTimelineId, manifest } = cut;
  const head = manifest.partitionHeads.find((row) => row.spaceId === owner.scope.spaceId)!;
  expect(head.headSequence).toBe(selected.partitionSequence);
  const replay = await verifyBranchAsMember(
    owner,
    branchTimelineId,
    head.partitionId,
    "diagnostic",
  );
  expect(replay.verified).toBe(true);
  expect(replay.checkpoints.find((row) => row.kind === "manifest_head")?.replayed).toBe(
    head.stateHash,
  );
  expect(replay.replay.stateHash).toBe(head.branchStateHash);
  prepared?.(cut);
  return {
    branchTimelineId,
    selectedEventId: selected.eventId,
    sequence: selected.partitionSequence,
    parentHash: head.stateHash,
    branchHash: head.branchStateHash,
  };
}
