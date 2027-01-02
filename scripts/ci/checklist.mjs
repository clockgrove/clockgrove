import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertPassingReceiptFacts,
  localRecoveryCommand,
  sameCommand,
} from "./canonical-commands.mjs";

import { nativeRecoveryReceipt } from "./native-recovery.mjs";

/** The Wave 0 exit checklist, each item with the work packet that owns its proof. */
const exitChecklist = JSON.parse(
  readFileSync(new URL("./wave0-exit-checklist.json", import.meta.url), "utf8"),
).items;
export const checklistItems = exitChecklist.map(({ item }) => item);

/** The receipts that can pass an item, each named on exactly one item by the data file's `proof`. */
const PROOFS = ["native-recovery", "local-recovery"];

/** Refuses a checklist whose proof keys are missing, repeated or unknown, so a pass cannot drift. */
export function validateExitChecklist(items) {
  for (const { proof } of items)
    assert(proof === undefined || PROOFS.includes(proof), `unknown checklist proof ${proof}`);
  for (const proof of PROOFS)
    assert.equal(
      items.filter((entry) => entry.proof === proof).length,
      1,
      `exactly one checklist item must carry proof ${proof}`,
    );
}
validateExitChecklist(exitChecklist);

export function checklist(candidate, execution, artifacts, results, items = exitChecklist) {
  validateExitChecklist(items);
  return items
    .map(({ item, owner, pending, proof }) => ({
      entry: {
        item,
        owner,
        commit: candidate.commit,
        tree: candidate.tree,
        disposition: "pending",
        command: null,
        job: execution.provider === "github-actions" ? "Quality/quality" : null,
        artifact: null,
        digest: null,
        observed: null,
        pending:
          pending ??
          `Current-candidate focused capability evidence and acceptance for ${owner}; historical commands alone are insufficient`,
      },
      proof,
    }))
    .map(({ entry, proof }) => {
      if (proof === "native-recovery") {
        const native = nativeRecoveryReceipt(candidate, artifacts, results);
        if (!native) return entry;
        return {
          ...entry,
          disposition: "passed",
          command: native.receipt.command,
          artifact: native.artifact.path,
          digest: native.artifact.digest,
          observed:
            "Native local Workers production authentication/DO adapters: actual persisted storage loss, complete unchanged PostgreSQL world/auth/Management rows, stable duplicate results and 1/1/1 counts. Hosted execution, successful Queue/webhook effects and whole-wave qualification remain pending.",
          pending: null,
        };
      }
      if (proof !== "local-recovery") return entry;
      const names = ["bootstrap.json", "local-recovery.json", "reproduction.json"];
      const receipts = names.map((name) => artifacts.find((artifact) => artifact.path === name));
      const recovery = results.find((result) => sameCommand(result.command, localRecoveryCommand));
      if (recovery?.status === "passed") {
        assertPassingReceiptFacts(recovery, candidate, localRecoveryCommand);
        assert(
          artifacts.some(
            (artifact) =>
              artifact.path === "local-recovery.log" && artifact.digest === recovery.outputDigest,
          ),
          "recovery retained log digest mismatch",
        );
      }
      if (!candidate.clean || receipts.some((value) => !value) || recovery?.status !== "passed")
        return {
          ...entry,
          pending:
            "Actual isolated disposal/bootstrap receipts, restored-history recovery and independent build comparison required; CI comparison and focused review remain pending",
        };
      return {
        ...entry,
        disposition: "passed",
        command: recovery.command,
        artifact: "local-recovery.json",
        digest: receipts[1].digest,
        observed:
          "Named local capability only: isolated bootstrap/disposal, exact restored PostgreSQL history, portable local/emulated recovery, independent worker/web build inventories; external review and published CI comparison pending",
        pending: null,
      };
    });
}
export async function validateChecklist(manifest) {
  assert(checklistItems.length > 0, "the Wave 0 exit checklist lists no items");
  assert.deepEqual(
    manifest.wave0Checklist.map((entry) => entry.item),
    checklistItems,
    "exactly one disposition per literal checklist item required",
  );
  for (const entry of manifest.wave0Checklist) {
    assert.equal(entry.commit, manifest.candidate.commit, "checklist commit mismatch");
    assert.equal(entry.tree, manifest.candidate.tree, "checklist tree mismatch");
    if (entry.disposition === "passed") {
      assert(
        entry.observed && !entry.pending && entry.command,
        "passed disposition requires observation and actual command",
      );
      assert(
        manifest.commands.some(
          (result) => result.status === "passed" && sameCommand(result.command, entry.command),
        ),
        "checklist command has no actual passing receipt",
      );
      assert(
        manifest.artifacts.some(
          (artifact) => artifact.path === entry.artifact && artifact.digest === entry.digest,
        ),
        "checklist safe artifact/hash missing",
      );
    } else assert(entry.pending && !entry.observed, "pending disposition requires named fact");
  }
  assert.deepEqual(
    manifest.wave0Checklist,
    checklist(manifest.candidate, manifest.execution, manifest.artifacts, manifest.commands),
    "checklist dispositions lack the current supported proof recipe",
  );
}
