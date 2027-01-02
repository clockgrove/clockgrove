// A play token remembers only the destination. The bearer stays on the member connection,
// and every runtime operation checks that member's current rights in the chosen place.
import type { BrowserScope, PrincipalId } from "@clockgrove/contracts";
import type { McpServer } from "@modelcontextprotocol/server";
import { jwtVerify, SignJWT } from "jose";
import type { GuestMcp } from "./guest-mcp.js";
import { accepted, SharedRefusal } from "./guest-tools/accepted.js";
import { guestTools } from "./guest-tools/index.js";
import { placeVisitor } from "./guest-tools/registry.js";
import type { Fields } from "./guest-tools/schema.js";
import { listedFeatures } from "./guest-tools/shared-features.js";
import { retrySubject, sharedPlay, sharedScope } from "./guest-tools/shared-play.js";
import { admissionChecks } from "./play-caller.js";

export type MemberPlay = Pick<GuestMcp, "visit" | "apps" | "citations" | "entryHome"> & {
  games(request: Request): Promise<Response>;
  runtime?(request: Request): Promise<Response>;
  operation?: NonNullable<import("./guest-tools/shared-play.js").SharedGuest["operation"]>;
  retrySecret: string;
};

const type = "clockgrove-play-destination+jwt";
/** The signature authenticates the destination. The caller statement matches sub to its principal. */
export async function playDestinationToken(token: string, key: Uint8Array, subject?: string) {
  const { payload } = await jwtVerify(token, key, {
    algorithms: ["HS256"],
    typ: type,
    ...(subject && { subject }),
  });
  if (!payload.sub) throw new Error("Missing destination subject");
  return { scope: sharedScope(payload.world), subject: payload.sub };
}

export function memberPlay(
  port: MemberPlay,
  principal: PrincipalId,
  credential: string,
  origin: string,
  admitted?: { token: string; scope: Fields; subject: string },
) {
  const key = new TextEncoder().encode(port.retrySecret);
  const subject = admitted?.subject ?? retrySubject(principal);
  let town: Promise<Fields> | undefined;
  function home() {
    town ??= port
      .games(new Request(new URL("/internal/guest-scope", origin)))
      .then(accepted)
      .then(({ scope }) => sharedScope(scope));
    return town;
  }
  async function bind(world: Fields) {
    return new SignJWT({
      world: sharedScope({ ...world, tenantId: world.tenantId ?? (await home()).tenantId }),
    })
      .setProtectedHeader({ alg: "HS256", typ: type })
      .setSubject(subject)
      .sign(key);
  }
  async function destination(token: string) {
    if (token === admitted?.token) return admitted.scope;
    if (token === "world") return home();
    try {
      return (await playDestinationToken(token, key, subject)).scope;
    } catch {
      throw new SharedRefusal({ ok: false, status: 403, error: "invalid-destination" });
    }
  }
  const shared = sharedPlay({ ...port, member: { credential, destination, subject } }, origin, 0);
  const member = {
    home,
    bind,
    subject,
    claimPass: async (pass: string) => {
      const claimed = await port.games(
        new Request(new URL("/internal/member-pass", origin), {
          method: "POST",
          headers: { authorization: `Bearer ${credential}` },
          body: JSON.stringify({ account: principal, pass }),
        }),
      );
      // From here on the account plays as the guest it claimed: what was read before is stale.
      if (claimed.ok) admissionChecks()?.caller.forget();
      return claimed;
    },
  };
  return {
    member,
    shared,
    async discover(body: string) {
      let method: unknown;
      try {
        method = JSON.parse(body)?.method;
      } catch {
        return undefined;
      }
      if (method !== "tools/list" && method !== "server/discover") return undefined;
      const response = await port.games(new Request(new URL("/internal/guest-narrator", origin)));
      return listedFeatures(response.ok ? ((await response.json()) as Fields).sharedFeatures : []);
    },
    register(
      server: McpServer,
      fail: (text: string) => void,
      sent: Response | undefined,
      sharedFeatures: ReadonlySet<string> | undefined,
      playOnly = false,
    ) {
      for (const tool of guestTools) {
        if (
          !tool.names.includes("use_pass") &&
          !tool.names.every(
            (name) => name.startsWith("play_") && (playOnly || name !== "play_remove"),
          )
        )
          continue;
        tool.register({
          server,
          sharedFeatures,
          fail,
          shared,
          visit: placeVisitor(port.visit, shared, origin, { credential, subject }),
          entryHome: port.entryHome,
          member,
          sent,
          program: undefined,
          call: async () => Response.json({ error: "unavailable" }, { status: 404 }),
          gazette: async () => undefined,
          cited: async (day, ids) =>
            port.citations?.((await home()) as unknown as BrowserScope, day, ids),
        });
      }
    },
  };
}
