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
export interface PlaceMessages {
  readonly messages: readonly { readonly scope: RuntimeScope; readonly message: PlaceMessage }[];
  /** Where the next read goes on, when there are more. */
  readonly after?: bigint;
}

export async function readPlaceMessages(
  client: PostgreSqlClient,
  tenantId: TenantId,
  dispatchId: string,
  after?: bigint,
): Promise<PlaceMessages> {
  const read = await readPlaceEvents(client, tenantId, dispatchId, after);
  if (read === undefined) return { messages: [] };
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
  return {
    messages: events.flatMap(({ event, departed }) =>
      placeMessages(policy?.places ?? [], event, departed).map((message) => ({
        scope: {
          tenantId,
          worldId,
          timelineId,
          spaceId: decodeOpaqueId(message.toSpaceId, "SpaceId"),
        },
        message,
      })),
    ),
    ...(read.after !== undefined && { after: read.after }),
  };
}

/**
 * Hands each message to the owner of the place it is for, one after another and in order, holding
 * nothing meanwhile. It throws when one is not taken, so the dispatch stays unconsumed and is
 * delivered again; what was taken already answers from its receipt.
 */
export async function deliverPlaceMessages(
  read: (after?: bigint) => Promise<PlaceMessages>,
  answer: AnswerPlace,
): Promise<void> {
  let page: PlaceMessages | undefined;
  do {
    page = await read(page?.after);
    for (const { scope, message } of page.messages) {
      const { outcome } = await answer(scope, message);
      if (outcome === "rejected")
        throw new Error(`a place did not take message ${message.eventId}`);
    }
  } while (page.after !== undefined);
}
