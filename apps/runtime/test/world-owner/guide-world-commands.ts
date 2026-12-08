import { decodeCanonicalNode } from "@clockgrove/application";
import type { WorldState } from "@clockgrove/domain";
import { expect } from "vitest";
import { advanceCommand } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";
export function guideWorldCommands(owner: NativeWorldOwner) {
  const state = async () =>
    (
      decodeCanonicalNode(
        JSON.parse(await owner.sql("SELECT document FROM clockgrove.partition_states")),
      ) as { state: WorldState }
    ).state;
  async function command(id: string, type: string, payload: object, target = 0n) {
    const submit = async () => {
      const revision =
        type === "world.advance"
          ? null
          : BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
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
    await perceive();
  }
  async function perceive() {
    const result = await owner.request(
      `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
      null,
    );
    expect(result.status).toBe(200);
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
    perceive,
    command,
    move,
    advance: (id: string, to: bigint) => command(id, "world.advance", {}, to),
  };
}
