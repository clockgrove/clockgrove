import type { JournalExecuteRequest, WorldCommandAppend } from "@clockgrove/application";
import { encodeRequest } from "./postgres-journal.js";
import { type PostgreSqlClient, withClientStatement } from "./postgres-transaction.js";

/** An eventless visitor decision to save with the act it selected, or alone. */
export interface PendingAsk {
  readonly request: string;
  readonly commandHex: string;
  readonly caller: {
    readonly tenantId: string;
    readonly principalId: string;
    readonly privacyCeiling: string;
    readonly callerKind: string;
    readonly authenticationMethod: string;
  };
}

export function pendingAsk(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
  answer?: unknown,
): PendingAsk {
  if (
    request.command.type !== "visitor.referee" ||
    append.events.length ||
    append.dispatches?.length
  )
    throw new TypeError("Only an eventless referee decision can accompany an act.");
  const { authorization } = request;
  return {
    caller: {
      tenantId: authorization.tenantId,
      principalId: authorization.principalId,
      privacyCeiling: JSON.stringify(authorization.privacyCeiling),
      callerKind: authorization.callerKind ?? "",
      authenticationMethod: authorization.authentication?.method ?? "",
    },
    commandHex: Buffer.from(request.commandBytes).toString("hex"),
    request: encodeRequest(request, {
      aggregate: true,
      visitor: true,
      askResult: {
        commandId: request.command.commandId,
        outcome: append.outcome,
        visitorDenial: append.visitorDenial,
        referee: append.referee,
        stableResult: append.stableResult,
        projectionDelta: append.projectionDelta,
        events: [],
        dispatches: [],
      },
      answer,
    }),
  };
}

export async function saveAsk(client: PostgreSqlClient, ask: PendingAsk): Promise<void> {
  await withClientStatement(client, "SELECT clockgrove.save_ask($1::jsonb)", [ask]);
}
