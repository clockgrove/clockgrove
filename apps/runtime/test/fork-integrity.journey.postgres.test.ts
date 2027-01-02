// test-tier: 1
// test-seconds: 8
// test-claim: An altered event or a missing tail prevents publication of a living copy.
// test-reason: Corrupt the real journal and inspect the transaction's durable outcome.

import { expect, it } from "vitest";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("refuses changed and missing journal entries without leaving a copy", async () => {
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      await enablePreviewInspection(owner);
      const { timelineId } = owner.scope;
      const tail = await owner.sql(
        `SELECT max(journal_position) FROM clockgrove.journal_events WHERE timeline_id='${timelineId}'`,
      );
      const refused = async (key: string, damage: string) => {
        await owner.sql(`SET session_replication_role = replica;
          ${damage} WHERE journal_position=${tail}`);
        await expect(forkFixtureWorld(owner, key)).rejects.toMatchObject({
          name: "ForkRefusedError",
          code: "fork_point_unavailable",
        });
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.timelines WHERE parent_timeline_id='${timelineId}'`,
          ),
        ).toBe("0");
        expect(await owner.sql("SELECT count(*) FROM clockgrove.fork_manifests")).toBe("0");
      };
      await refused("changed", "UPDATE clockgrove.journal_events SET payload='{\"changed\":true}'");
      await refused("missing", "DELETE FROM clockgrove.journal_events");
    },
    { modelRoutes: false },
  );
});
