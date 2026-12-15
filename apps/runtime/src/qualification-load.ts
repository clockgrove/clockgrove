import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withAtomicWorldCommands } from "@clockgrove/persistence";
import { nowDate } from "./clock.js";
import type { qualificationOwner } from "./qualification.js";
import {
  assertWorldCommandContext,
  PostgreSqlCommandOwner,
  worldAuthorization,
} from "./world-commands.js";

export async function qualifyLoad(
  client: PostgreSqlClient,
  { scope, context }: Awaited<ReturnType<typeof qualificationOwner>>,
  load: "hotSpace" | "catchUpStorm",
) {
  const authorization = worldAuthorization(context);
  const rollback = new Error("End qualification load");
  let commands = 0;
  try {
    await withAtomicWorldCommands(client, authorization, async (transaction) => {
      const owner = new PostgreSqlCommandOwner(transaction);
      // One point on each sweep in load-curves.long-run.test.ts. The driver supplies concurrency.
      if (load === "hotSpace") {
        const { routingEpoch } = await owner.reader.route(authorization, scope);
        const { tenantId, worldId, timelineId } = scope;
        const commandId = decodeOpaqueId(crypto.randomUUID(), "CommandId");
        const result = await owner.submit(
          {
            scope,
            epochs: { routingEpoch, authorityEpoch: routingEpoch },
            command: {
              schemaVersion: 1,
              commandId,
              type: "world.weather.set",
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
              payload: { schemaVersion: 2, rainIntensity: 5000 },
            },
          },
          context,
        );
        if (result.outcome !== "committed") throw new Error("Weather command refused");
        commands = 1;
      } else {
        assertWorldCommandContext(context, scope, "runtime:world-clock");
        const advanced = await owner.advanceBy(scope, { spanMs: 120_000n });
        if (
          !advanced.complete ||
          advanced.commands.some((result) => result.outcome !== "committed")
        )
          throw new Error("Incomplete catch-up");
        commands = advanced.commands.length;
      }
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  if (!commands) throw new Error("Empty qualification load");
  return commands;
}
