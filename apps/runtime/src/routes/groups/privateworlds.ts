import { validWriting } from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import {
  decodePrivateWorldBody,
  PRIVATE_WORLD_ROUTES,
  type PrivateWorldAction,
  privateWorldAnswer,
} from "../../private-worlds.js";
import { WorldOwnerUnavailableError } from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer } from "../group.js";
import { playOperation } from "../play.js";
import { BodyTooLargeError, type RequestNote, readBoundedText, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    privateworlds: true;
  }
}

/** Worlds people start from a town's pack and enter by invitation. */
export const privateworldsRoutes: RouteGroup<"privateworlds"> = {
  id: "privateworlds",
  routes: Object.entries(PRIVATE_WORLD_ROUTES).map(([path, action]) =>
    playOperation({
      path,
      logs: "runtime_action_answered",
      right: {
        grant:
          action === "list" || action === "start" || action === "enter"
            ? "runtime:private-world-entry"
            : action === "leave"
              ? "runtime:world-observe"
              : "runtime:world-command",
        access: action === "list" || action === "roster" ? "read" : "command",
      },
      handle: (server, request, note, right) => privateWorld(server, request, note, right, action),
    }),
  ),
};

async function privateWorld(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  action: PrivateWorldAction,
): Promise<Response> {
  try {
    let body!: ReturnType<typeof decodePrivateWorldBody>;
    const identified = await server.authenticator.identifyWith(
      request,
      async () => {
        const text = await readBoundedText(request, 4096);
        if (text === undefined) throw new BodyTooLargeError();
        const raw = JSON.parse(text);
        note.inspection?.target(raw);
        body = decodePrivateWorldBody(action, raw);
        return body.scope;
      },
      note.inspection,
    );
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...body.scope, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    note.authorization = "authorized";
    if (action === "start" && typeof body.fields.key === "string") {
      const refused = await server.sensitiveText(
        { callKey: body.fields.key },
        body.scope,
        context,
        note,
      );
      if (refused) return refused;
    }
    if (action === "carryover") {
      const { text } = body.fields;
      if (!validWriting(text)) throw new ContractDecodeError("text", "expected a visitor writing");
      const refused =
        (await server.sensitiveText([text], body.scope, context, note)) ??
        server.freeTextSafety(context, note) ??
        // Every later birth from this pack can receive the writing, including entry by anyone.
        (await server.personalDetails([text], body.scope, context, note, request, {
          audience: "open",
        }));
      if (refused) return refused;
    }
    const port = server.bindings.privateWorlds;
    if (port === undefined) throw new WorldOwnerUnavailableError();
    return await privateWorldAnswer(action, body, context, port, note);
  } catch (error) {
    return server.worldCommandFailure(note, error, true, true);
  }
}
