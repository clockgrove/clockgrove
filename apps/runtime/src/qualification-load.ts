import { decodeClockCommand, isClockCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withAtomicWorldCommands } from "@clockgrove/persistence";
import { now, nowDate } from "./clock.js";
import type { QualificationOwner } from "./qualification.js";
import { PostgreSqlCommandOwner, worldAuthorization } from "./world-commands.js";

// Keep the one alarm slot separate from both the live world and the service probe.
export const LOAD_PROBE = "qualification-wave3-load";
export type QualificationLoad = "hotSpace" | "catchUpStorm";

export async function qualifyLoad(
  client: PostgreSqlClient,
  { scope, context }: QualificationOwner,
  load: QualificationLoad,
  wake: (owner: PostgreSqlCommandOwner, wallTime: bigint) => Promise<number>,
) {
  const authorization = worldAuthorization(context);
  const rollback = new Error("End qualification load");
  let commands = 0;
  try {
    await withAtomicWorldCommands(client, authorization, async (transaction) => {
      const owner = new PostgreSqlCommandOwner(transaction);
      // One point on each sweep in load-curves.long-run.test.ts. The driver supplies concurrency.
      const { routingEpoch } = await owner.reader.route(authorization, scope);
      const { tenantId, worldId, timelineId } = scope;
      const wallTime = BigInt(now());
      const submit = async (type: string, payload: unknown) => {
        const commandId = decodeOpaqueId(crypto.randomUUID(), "CommandId");
        const result = await owner.submit(
          {
            scope,
            ...(isClockCommand(type) ? { clockCommand: decodeClockCommand(type, payload) } : {}),
            epochs: { routingEpoch, authorityEpoch: routingEpoch },
            command: {
              schemaVersion: 1,
              commandId,
              type,
              target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
              expected: {},
              issuedAt: nowDate().toISOString(),
              context: {
                version: 1,
                correlationId: context.correlationId,
                requestId: context.requestId,
              },
              attribution: {
                effectiveActorId: context.principalId,
                causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
              },
              payload,
            },
          },
          context,
          () => (load === "hotSpace" ? wallTime : wallTime - 120_000n),
        );
        if (result.outcome !== "committed") throw new Error("Qualification command refused");
      };
      if (load === "hotSpace") {
        await submit("world.weather.set", { schemaVersion: 2, rainIntensity: 5000 });
        commands = 1;
      } else {
        // Resume at the one-world, two-minute storm anchor from load-curves.long-run.test.ts.
        await submit("SetClockPolicy", {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 1,
          catchUpCapMs: 31_536_000_000n,
        });
        await submit("ResumeWorld", { schemaVersion: 1 });
        commands = await wake(owner, wallTime);
      }
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  if (!commands) throw new Error("Empty qualification load");
  return commands;
}
