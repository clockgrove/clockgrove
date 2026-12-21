import { authorizeRuntimePrincipal, resolveRuntimePrincipal } from "@clockgrove/application";
import { decodeBrowserScope, encodeCanonicalNode } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  decodeVisitorReceipt,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
import type { LocalWorldOptions } from "../local/world.js";
import { guestIssuerPort } from "../src/guest-shared.js";
import { TrustedIssuers } from "../src/trusted-issuers.js";
import { decodeWorldCommandInput, PostgreSqlCommandOwner } from "../src/world-commands.js";

export type GuestFixture = Parameters<NonNullable<LocalWorldOptions["onGuestFixture"]>>[0];

// Authenticate each traffic generator once. The paused world has fixed memberships for the
// burst, but each act still goes through the command owner and its own journal transaction.
export function guestBackground(
  { runtime, management, world }: GuestFixture,
  origin: string,
  scope: unknown,
) {
  const place = decodeBrowserScope(scope);
  const owner = new PostgreSqlCommandOwner(runtime);
  const provider = new TrustedIssuers(
    [guestIssuerPort("urn:clockgrove:private-games", (request) => fetch(request), origin)],
    (issuer, subject) => management.resolveIdentity(issuer, subject),
  );
  return async (token: string, identity: Record<string, string>) => {
    const verified = await provider.authenticate(token);
    const principal = await resolveRuntimePrincipal(verified, management);
    const caller = await authorizeRuntimePrincipal(
      verified,
      principal,
      place,
      { workspace: management, world },
      "runtime:world-command",
    );
    if (
      caller.personaId !== identity.personaId ||
      caller.worldMembershipId !== identity.worldMembershipId
    )
      throw new Error("Unexpected guest visitor");
    return async (action: VisitorAction) => {
      const { body } = visitorRequest(place, identity, action);
      const input = decodeWorldCommandInput(body);
      const context = constructTrustedExecutionContext({
        version: 1,
        ...place,
        ...caller,
        requestId: input.command.context.requestId,
        correlationId: input.command.context.correlationId,
        codeVersion: "test",
        protocolVersion: 1,
      });
      const result = await owner.submit(input, context);
      const receipt = decodeVisitorReceipt(encodeCanonicalNode(result));
      identity.partitionRevision = receipt.revision;
      return receipt.commandId;
    };
  };
}
