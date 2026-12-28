import {
  CLIENT_PRESENTS,
  ContractDecodeError,
  exactKeys,
  literal,
  record,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { readMediaSettings, renderTurn } from "../../media-desk.js";
import { story, turnArt } from "../../turn-art.js";
import { guestRadio, turnRadio } from "../../turn-radio.js";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import { type WorldMedia, worldTurn } from "../../world-media.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteBindings {
    readonly worldMedia?: WorldMedia;
  }
  interface RouteGroups {
    turns: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** Where a visitor or a watcher is, as the media desk draws and sounds it. */
    visitorTurn?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<PostgreSqlCommandOwner["visitorTurn"]>;
  }
}

/** The picture and sound clip of where a visitor is, by the same gates as Settings, or their words. */
export const turnsRoutes: RouteGroup<"turns"> = {
  id: "turns",
  routes: [
    route({
      path: "/v1/runtime/visitors/turn",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command", watchers: true },
      handle: async (server, request, note, right) => {
        const response = await visitorRead<
          "visitorTurn",
          { readonly turnMedia?: unknown; readonly presents?: unknown }
        >(server, request, note, right, {
          name: "visitorTurn",
          scopeApart: true,
          ask: async (read, scope, context, body) => {
            const { turnMedia, presents = "text" } = body;
            const asked = literal(
              turnMedia,
              [...CLIENT_PRESENTS, "painting", "strip", "radio"] as const,
              "turnMedia",
            );
            if (asked === "text")
              throw new ContractDecodeError(
                "turnMedia",
                "expected pictures, sound, both, painting, strip or radio",
              );
            const shows = literal(presents, CLIENT_PRESENTS, "presents");
            const factory = server.bindings.worldMedia;
            if (factory) {
              exactKeys(record(body, "turn"), ["scope", "turnMedia"], ["presents"], "turn");
              const turn = await read(scope, context);
              if (!turn.ok) return { answer: turn, ok: false };
              const content = await worldTurn(
                factory,
                {
                  scope,
                  holder: JSON.stringify([context.principalId, context.personaId]),
                  grant: () => server.mediaGrant(scope, context),
                  presents: shows,
                  answer: turn.answer,
                  story: () => story(server.bindings.worldCommands!, scope, context),
                  automatic: asked === "radio",
                },
                asked,
              );
              return { answer: { version: 1, answer: turn.answer, content }, ok: true };
            }
            if (asked === "radio")
              return {
                answer: {
                  version: 1,
                  content: [{ type: "text", text: "Radio play unavailable. Media is off." }],
                },
                ok: true,
              };
            const { mediaDesk } = server.bindings;
            const radio = guestRadio.get(request);
            const desk = mediaDesk === "invalid" ? undefined : mediaDesk;
            const grant = await server.mediaGrant(scope, context);
            const sound =
              radio &&
              turnRadio(
                desk,
                radio,
                shows === "both" || shows === "sound",
                scope,
                context.principalId,
                grant,
              );
            if (sound && asked === "sound")
              return { answer: { version: 1, ...(await sound) }, ok: true };
            const turn = await read(scope, context);
            if (!turn.ok) return { answer: turn, ok: false };
            if (asked === "painting" || asked === "strip") {
              const content = await turnArt(
                desk,
                asked,
                shows === "pictures" || shows === "both",
                scope,
                context,
                grant,
                server.bindings.worldCommands!,
                turn.answer,
              );
              return { answer: { version: 1, content }, ok: true };
            }
            const content = await renderTurn(
              desk,
              { pictures: asked !== "sound", sound: !sound && asked !== "pictures" },
              turn.answer,
              shows,
              async (port, presented) =>
                readMediaSettings(port, scope, context.principalId, grant, {
                  presents: presented,
                }),
            );
            const extra = await sound;
            return {
              answer: { version: 1, ...extra, content: [...content, ...(extra?.content ?? [])] },
              ok: true,
            };
          },
        });
        response.headers.set("cache-control", "private, no-store");
        return response;
      },
    }),
  ],
};
