import { decodeCanonicalNode } from "@clockgrove/application";
import { expect } from "vitest";
import { inspectNativeWorldOwner, type NativeWorldOwner } from "./native-harness.js";

/** Atomic journal commits are the durable lifecycle boundaries, including continuation chunks. */
export function scenarioRecovery(owner: NativeWorldOwner) {
  let previous = "";
  let lifecycleCuts = 0;
  const identities = () =>
    owner.sql(
      `SELECT coalesce(jsonb_agg(jsonb_build_array(event_id,event_type,payload) ORDER BY journal_position),'[]')
       FROM clockgrove.events WHERE payload ? 'kernelEvent'`,
    );
  const recover = async () => {
    // The cut includes the committed command's post-commit rule pass. Without rule-checked
    // parity the driver does not await it, and stopping the owner mid-pass leaves the rule
    // cursor short: the replacement queues no pass, so a later fork reports the partition
    // incomplete.
    const rules = await owner.request(
      `/scene/rule-passes?${new URLSearchParams(owner.scope)}`,
      null,
    );
    expect(rules.body).toEqual({ settled: true });
    const before = await inspectNativeWorldOwner(owner);
    const events = await identities();
    await owner.replace(true);
    // Inspection goes through the replacement owner and reconstructs from PostgreSQL.
    const after = await inspectNativeWorldOwner(owner);
    expect(after.partition).toEqual(before.partition);
    expect(await identities()).toBe(events);
  };
  return {
    async boundary() {
      const current = await identities();
      const lifecycle = (value: string) =>
        JSON.parse(value).filter(
          (row: [string, string, { kernelEvent: Parameters<typeof decodeCanonicalNode>[0] }]) =>
            String((decodeCanonicalNode(row[2].kernelEvent) as { type: string }).type).startsWith(
              "lifecycle.",
            ),
        );
      if (JSON.stringify(lifecycle(current)) !== JSON.stringify(lifecycle(previous || "[]"))) {
        lifecycleCuts++;
        await recover();
      }
      previous = current;
    },
    async final(lifecycle: boolean) {
      // The final authored step is the declared recovery cut for every scenario variant.
      await recover();
      if (lifecycle) expect(lifecycleCuts).toBeGreaterThan(0);
      previous = "";
      lifecycleCuts = 0;
    },
  };
}
