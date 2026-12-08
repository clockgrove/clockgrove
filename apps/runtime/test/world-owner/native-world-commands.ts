import { decodeCanonicalNode } from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import { expect } from "vitest";
import { advanceCommand } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

async function settlePerceptions(owner: NativeWorldOwner) {
  expect(
    (await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null))
      .status,
  ).toBe(200);
}

/** Submit native fixture commands against the live partition and await its owning side effects. */
export function nativeWorldCommands(
  owner: NativeWorldOwner,
  settle = () => settlePerceptions(owner),
) {
  const { tenantId, worldId, timelineId, spaceId } = owner.scope;
  const livePartition = `FROM clockgrove.partition_states WHERE tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${timelineId}' AND space_id='${spaceId}'`;

  const state = async () =>
    (
      decodeCanonicalNode(JSON.parse(await owner.sql(`SELECT document ${livePartition}`))) as {
        state: WorldState;
      }
    ).state;
  async function command(
    id: string,
    type: string,
    payload: object,
    target = 0n,
    expected?: bigint,
  ) {
    const submit = async () => {
      const revision =
        type === "world.advance"
          ? (expected ?? null)
          : BigInt(await owner.sql(`SELECT revision ${livePartition}`));
      const envelope = advanceCommand(owner.world, id, target, revision);
      return owner.submit(type === "world.advance" ? envelope : { ...envelope, type, payload });
    };
    let result = await submit();
    // A pending rule may commit between reading the revision and submitting this same command.
    for (let retry = 0; result.status === 409 && retry < 4; retry++) {
      expect(result.body).toEqual({ error: "world_command_conflict", kind: "partition" });
      result = await submit();
    }
    expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
    await settle();
  }
  const move = (id: string, actor: string, coordinates: readonly bigint[]) =>
    command(id, "movement.start", {
      schemaVersion: 1,
      objectId: actor,
      destination: { kind: "pose", pose: { frameId: "frame-grove", frameVersion: 1, coordinates } },
      unitsPerSecond: 1000n,
    });
  return {
    state,
    command,
    move,
    advance: (id: string, to: bigint, expected?: bigint) =>
      command(id, "world.advance", {}, to, expected),
  };
}
