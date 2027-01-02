import { authorizeRuntimePrincipal } from "@clockgrove/application";
import { decodeBrowserScope, encodeCanonicalNode } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { callerWorld, checkCaller } from "@clockgrove/persistence";
import {
  decodeVisitorReceipt,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
import type { LocalWorldOptions } from "../local/world.js";
import { guestIssuerPort } from "../src/guest-shared.js";
import { checkedCaller, TrustedIssuers } from "../src/trusted-issuers.js";
import { decodeWorldCommandInput, PostgreSqlCommandOwner } from "../src/world-commands.js";

export type GuestFixture = Parameters<NonNullable<LocalWorldOptions["onGuestFixture"]>>[0];

// Authenticate each traffic generator once. The paused world has fixed memberships for the
// burst, but each act still goes through the command owner and its own journal transaction.
export function guestBackground(
  { runtime, authority }: GuestFixture,
  origin: string,
  scope: unknown,
) {
  const place = decodeBrowserScope(scope);
  const owner = new PostgreSqlCommandOwner(runtime);
  const provider = new TrustedIssuers(
    [guestIssuerPort("urn:clockgrove:private-games", (request) => fetch(request), origin)],
    (issuer, subject) =>
      checkCaller(authority, issuer, subject, { scope: place, activity: "play" }),
  );
  return async (token: string, known?: Record<string, string>) => {
    const verified = await provider.authenticate(token);
    const facts = checkedCaller(verified);
    if (!facts || facts.refusal) throw new Error("Guest refused");
    const principal = facts.principalId;
    const caller = await authorizeRuntimePrincipal(
      verified,
      principal,
      place,
      {
        workspace: { resolveWorkspace: async () => facts.workspace },
        world: { resolveWorld: async () => callerWorld(facts, undefined, false) },
      },
      "runtime:world-command",
    );
    function context(requestId: string, correlationId: string) {
      return constructTrustedExecutionContext({
        version: 1,
        ...place,
        ...caller,
        requestId,
        correlationId,
        codeVersion: "test",
        protocolVersion: 1,
      });
    }
    const identity =
      known ??
      (await owner.visitorContext(place, context(crypto.randomUUID(), crypto.randomUUID())));
    if (
      caller.personaId !== identity.personaId ||
      caller.worldMembershipId !== identity.worldMembershipId
    )
      throw new Error("Unexpected guest visitor");
    return async (action: VisitorAction) => {
      const { body } = visitorRequest(place, identity, action);
      const input = decodeWorldCommandInput(body);
      const { requestId, correlationId } = input.command.context;
      const result = await owner.submit(input, context(requestId, correlationId));
      const receipt = decodeVisitorReceipt(encodeCanonicalNode(result));
      identity.partitionRevision = receipt.revision;
      return receipt.commandId;
    };
  };
}
