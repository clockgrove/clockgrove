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
