import {
  type PlaceMessage,
  placeMessages,
  placesPolicyOf,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId, type TenantId } from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  readPlaceEvents,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { RuntimeScope } from "./types.js";

/** One place's owner recording what a message means for it (`PostgreSqlCommandOwner.answerPlace`). */
export type AnswerPlace = (
  /** The place's own scope, which its owner is named by. */
  scope: RuntimeScope,
  message: PlaceMessage,
) => Promise<Pick<WorldCommandResult, "outcome">>;

/** What the command behind a dispatch recorded for other places, each with the place it is for. */
export async function readPlaceMessages(
  client: PostgreSqlClient,
  tenantId: TenantId,
  dispatchId: string,
): Promise<readonly { readonly scope: RuntimeScope; readonly message: PlaceMessage }[]> {
  const read = await readPlaceEvents(client, tenantId, dispatchId);
  if (read === undefined) return [];
  const { authorization, scope, events } = read;
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope,
    "policies",
  );
  const policy = placesPolicyOf(
    installed.resources.map(({ content, path }) => ({ bytes: content, path })),
    decodeResource,
  );
  const { worldId, timelineId } = scope;
  return events.flatMap(({ event, departed }) =>
    placeMessages(policy?.places ?? [], event, departed).map((message) => ({
      scope: {
        tenantId,
        worldId,
        timelineId,
        spaceId: decodeOpaqueId(message.toSpaceId, "SpaceId"),
      },
      message,
    })),
  );
}

/**
 * Hands each message to the owner of the place it is for, one after another and in order, holding
 * nothing meanwhile. It throws when one is not taken, so the dispatch stays unconsumed and is
 * delivered again; what was taken already answers from its receipt.
 */
export async function deliverPlaceMessages(
  messages: Awaited<ReturnType<typeof readPlaceMessages>>,
  answer: AnswerPlace,
): Promise<void> {
  for (const { scope, message } of messages) await answer(scope, message);
}
