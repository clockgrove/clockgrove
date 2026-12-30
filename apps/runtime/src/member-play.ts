// A play token remembers only the destination. The bearer stays on the member connection,
// and every runtime operation checks that member's current rights in the chosen place.
import type { BrowserScope, PrincipalId } from "@clockgrove/contracts";
import type { McpServer } from "@modelcontextprotocol/server";
import { jwtVerify, SignJWT } from "jose";
import type { GuestMcp } from "./guest-mcp.js";
import { accepted, SharedRefusal } from "./guest-tools/accepted.js";
import { guestTools } from "./guest-tools/index.js";
import { privateAnswers } from "./guest-tools/private-play.js";
import type { Fields } from "./guest-tools/schema.js";
import { retrySubject, sharedPlay, sharedScope } from "./guest-tools/shared-play.js";

export type MemberPlay = Pick<GuestMcp, "apps" | "citations"> & {
  games(request: Request): Promise<Response>;
  runtime(request: Request): Promise<Response>;
  retrySecret: string;
};

const type = "clockgrove-play-destination+jwt";
export function memberPlay(
  port: MemberPlay,
  principal: PrincipalId,
  credential: string,
  origin: string,
) {
  const key = new TextEncoder().encode(port.retrySecret);
  const subject = retrySubject(principal);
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
    if (token === "town") return home();
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ["HS256"],
        typ: type,
        subject,
      });
      return sharedScope(payload.world);
    } catch {
      throw new SharedRefusal({ ok: false, status: 403, error: "invalid-destination" });
    }
  }
  const shared = sharedPlay({ ...port, member: { credential, destination, subject } }, origin, 0);
  return {
    shared,
    register(
      server: McpServer,
      fail: (text: string) => void,
      sent: Response | undefined,
      playOnly = false,
    ) {
      for (const tool of guestTools) {
        if (
          !tool.names.every(
            (name) => name.startsWith("play_") && (playOnly || name !== "play_remove"),
          )
        )
          continue;
        tool.register({
          server,
          fail,
          shared,
          member: { home, bind, subject },
          sent,
          program: undefined,
          nextAct: () => shared,
          call: async () => Response.json({ error: "unavailable" }, { status: 404 }),
          gazette: async () => undefined,
          cited: async (day, ids) =>
            port.citations?.((await home()) as unknown as BrowserScope, day, ids),
          ...privateAnswers(fail),
        });
      }
    },
  };
}
