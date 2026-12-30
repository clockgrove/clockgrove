import { AuthorizationRefusedError } from "@clockgrove/application";
import {
  decodeOpaqueId,
  decodePurchaseRequest,
  decodeWorldOfferRequest,
  type PurchaseRequest,
} from "@clockgrove/contracts";
import { nowDate } from "../../clock.js";
import { INSPECT_GRANT } from "../../inspector.js";
import {
  PURCHASE_GRANT,
  purchaseCommand,
  purchaseReceipt,
  purchaseRequestCommandId,
} from "../../purchases.js";
import { type PreparedCommandFields, WorldOwnerUnavailableError } from "../../world-commands.js";
import { runRead } from "../audited-reads.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  worldResultStatus,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    purchases: true;
  }
}

/** A developer's offers, and the purchases its server grants and refunds. */
export const purchasesRoutes: RouteGroup<"purchases"> = {
  id: "purchases",
  routes: [
    route({
      path: "/v1/runtime/purchases",
      logs: "world_command_answered",
      right: { grant: PURCHASE_GRANT },
      handle: purchase,
    }),
    route({
      path: "/v1/runtime/offers",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(server, request, note, right, decodeWorldOfferRequest, server.bindings.worldOffers),
    }),
  ],
};

/**
 * A purchase grant or refund from the developer's server (issue 329): the server builds the
 * `purchase.grant` / `purchase.refund` command under `runtime:world-purchase` (the world's owner's
 * by default, delegable; never an actor's or a system identity's), its command ID the
 * purchase id's, so the journal grants a purchase once and a retry replays its receipt. A prior
 * attempt is matched by its scope and fields, not by who sent it, so a second holder's same
 * request replays it and an owner refunds what a delegate granted. The caller is authorized
 * before any answer, and a refused caller writes no receipt. A refund needs the purchase's
 * committed grant with the same fields. No world mode refuses either: they record the
 * developer's outside bookkeeping, as clock controls are exempt.
 */
function purchase(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  let purchase: PurchaseRequest | undefined;
  return server.submitWorldCommand(
    request,
    note,
    async (identified) => {
      const decoded = decodePurchaseRequest(await readBoundedJson(request));
      purchase = decoded;
      const prepareBuilt = server.bindings.worldCommands?.prepareBuilt;
      if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
      const metadata = readMetadata(identified.correlationHeader);
      const issuedAt = nowDate().toISOString();
      const named = (action: PurchaseRequest["action"]) =>
        decodeOpaqueId(purchaseRequestCommandId(action, decoded.purchaseId), "CommandId");
      const build = (action: PurchaseRequest["action"]) => (fields: PreparedCommandFields) =>
        purchaseCommand(decoded, action, fields.principalId ?? identified.principalId, {
          epochs: fields.epochs,
          expectedRevision: fields.expectedRevision ?? 0n,
          context: fields.context ?? metadata,
          issuedAt: fields.issuedAt ?? issuedAt,
        });
      const refund = decoded.action === "refund";
      const prepared = await prepareBuilt(
        decoded.scope,
        identified.principalId,
        named(decoded.action),
        build(decoded.action),
        {
          revision: true,
          priorPrincipal: true,
          correlationId: metadata.correlationId,
          externalIdentityId: identified.identity.externalIdentityId,
          ...(refund && { needs: { commandId: named("grant"), build: build("grant") } }),
        },
      );
      if (prepared.input === undefined)
        throw new AuthorizationRefusedError("tenant membership required");
      return {
        input: prepared.input,
        prepared,
        ...(refund && prepared.needed !== true ? { refused: "purchase_not_granted" as const } : {}),
      };
    },
    (result, replayed) => {
      note.outcome = replayed ?? result.outcome;
      if (result.value.status === "committed") note.revision = result.value.revision;
      return jsonResponse(
        purchaseReceipt(purchase as PurchaseRequest, result),
        worldResultStatus(result),
      );
    },
    { grant: right.grant, recordDenial: false, modeExempt: true, authorizeFirst: true },
  );
}
