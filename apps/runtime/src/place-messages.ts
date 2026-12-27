import {
  JournalRevisionConflictError,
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
import { WorldCatchingUpError } from "./world-commands.js";

/** Encode unfinished work before RPC can discard the error's prototype. */
export function placeAnswerFailure(error: unknown): Pick<WorldCommandResult, "outcome"> {
  if (error instanceof WorldCatchingUpError) return { outcome: "waiting" };
  throw error;
}

/** One place's owner recording what a message means for it (`PostgreSqlCommandOwner.answerPlace`). */
export type AnswerPlace = (
  /** The place's own scope, which its owner is named by. */
  scope: RuntimeScope,
  message: PlaceMessage,
) => Promise<Pick<WorldCommandResult, "outcome">>;

/** What the command behind a dispatch recorded for other places, each with the place it is for. */
export interface PlaceMessages {
  readonly messages: readonly { readonly scope: RuntimeScope; readonly message: PlaceMessage }[];
  /** The line they were read on, in a world that can go back. */
  readonly undoLine?: bigint;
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
    messages: events.flatMap(({ event, departed, line }) =>
      placeMessages(policy?.places ?? [], event, departed, line).map((message) => ({
        scope: {
          tenantId,
          worldId,
          timelineId,
          spaceId: decodeOpaqueId(message.toSpaceId, "SpaceId"),
        },
        message,
      })),
    ),
    ...(read.undoLine !== undefined && { undoLine: read.undoLine }),
    ...(read.after !== undefined && { after: read.after }),
  };
}

/**
 * Hands each message to the owner of the place it is for, one after another and in order, holding
 * nothing meanwhile. It throws when one is not taken, so the dispatch stays unconsumed and is
 * delivered again; what was taken already answers from its receipt. In a world that can go back it
 * answers with the line it read on, the only one on which the dispatch is then consumed.
 */
export async function deliverPlaceMessages(
  read: (after?: bigint) => Promise<PlaceMessages>,
  answer: AnswerPlace,
): Promise<bigint | undefined> {
  // A retry should cost one round of catch-up across places. Never let a later message
  // overtake unfinished work in its own place, including on a subsequent page.
  const waiting = new Set<RuntimeScope["spaceId"]>();
  let page: PlaceMessages | undefined;
  let undoLine: bigint | undefined;
  do {
    page = await read(page?.after);
    undoLine ??= page.undoLine;
    // An undo since the first page may have taken back what that page was answered with, so this one
    // no longer follows on from it: all of it is read again.
    if (undoLine !== undefined && page.undoLine !== undefined && page.undoLine !== undoLine)
      throw new JournalRevisionConflictError("undo-line", undoLine, page.undoLine);
    for (const { scope, message } of page.messages) {
      if (waiting.has(scope.spaceId)) continue;
      const { outcome } = await answer(scope, message).catch(placeAnswerFailure);
      if (outcome === "waiting") waiting.add(scope.spaceId);
      if (outcome === "rejected")
        throw new Error(`a place did not take message ${message.eventId}`);
    }
  } while (page.after !== undefined);
  if (waiting.size > 0) throw new WorldCatchingUpError();
  return undoLine;
}
