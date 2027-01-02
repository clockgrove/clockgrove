import { isDeepStrictEqual } from "node:util";
import { idsShown, type TurnAnswer } from "@clockgrove/client";
import {
  CLIENT_PRESENTS,
  ContractDecodeError,
  exactKeys,
  literal,
  record,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { now } from "../../clock.js";
import { guestTurns } from "../../guest-tools/turn-content.js";
import { notice } from "../../media-failure.js";
import { placeRead } from "../../play-metrics.js";
import { comicPlayers, story } from "../../turn-art.js";
import { comparison, type rememberLook, type TurnAudio } from "../../turn-choices.js";
import type { TurnChoices } from "../../turn-radio.js";
import { recollection } from "../../turn-recollections.js";
import type { RuntimeScope, TurnLook } from "../../types.js";
import { assertWorldCommandContext, type PostgreSqlCommandOwner } from "../../world-commands.js";
import {
  availableMedia,
  paintingFacts,
  shippedPainting,
  type WorldMedia,
  warmMedia,
  worldTurn,
} from "../../world-media.js";
import { type RouteGroup } from "../group.js";
import { playOperation } from "../play.js";

import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteBindings {
    readonly deferTextLook?: (scope: RuntimeScope, context: TrustedContext, look: TurnLook) => void;
    readonly comparisonPending?: () => boolean;
    readonly rememberLook?: (
      scope: RuntimeScope,
      context: TrustedContext,
      look: TurnLook,
      audio: TurnAudio,
    ) => ReturnType<typeof rememberLook>;
    readonly turnChoices?: (
      scope: RuntimeScope,
      context: TrustedContext,
      choices: Partial<TurnChoices>,
    ) => Promise<TurnChoices>;
    readonly worldMedia?: WorldMedia;
  }
  interface RouteGroups {
    turns: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** Where a visitor or a watcher is, as the factory draws and sounds it. */
    visitorTurn?(
      scope: RuntimeScope,
      context: TrustedContext,
      painting?: boolean,
    ): ReturnType<PostgreSqlCommandOwner["visitorTurn"]>;
  }
}

/** The picture and sound clip of where a visitor is, by the same gates as Settings, or their words. */
export const turnsRoutes: RouteGroup<"turns"> = {
  id: "turns",
  routes: [
    playOperation({
      path: "/v1/runtime/visitors/turn",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command", watchers: true },
      handle: async (server, request, note, right) => {
        const response = await visitorRead<
          "visitorTurn",
          { readonly turnMedia?: unknown; readonly presents?: unknown; readonly clip?: unknown }
        >(server, request, note, right, {
          name: "visitorTurn",
          scopeApart: true,
          ask: async (read, scope, context, body, conversationReader) => {
            const started = now();
            const { turnMedia, presents = "text" } = body;
            if (turnMedia === "board" || turnMedia === "review" || turnMedia === "memory")
              return recollection(
                server,
                scope,
                context,
                conversationReader,
                turnMedia,
                record(body, "turn"),
              );
            let textOnly = false;
            let selection = turnMedia;
            if (turnMedia === "choices" || turnMedia === "preferred") {
              if (
                turnMedia === "preferred" &&
                !context.grants.some((grant) => grant === "runtime:world-command")
              )
                return { answer: { content: [] }, ok: true };
              assertWorldCommandContext(context, scope);
              const options = record(body, "turn");
              const change = turnMedia === "choices";
              exactKeys(
                options,
                ["scope", "turnMedia"],
                change ? ["pictures", "sound"] : ["presents"],
                "turn",
              );
              const choices: Partial<TurnChoices> = {};
              for (const key of ["pictures", "sound"] as const) {
                const value = options[key];
                if (value === undefined) continue;
                if (typeof value !== "boolean")
                  throw new ContractDecodeError(key, "expected boolean");
                choices[key] = value;
              }
              if (!server.bindings.turnChoices) return { answer: { content: [] }, ok: !change };
              const saved =
                (change ? undefined : guestTurns.get(request)?.choices) ??
                (await server.bindings.turnChoices(scope, context, choices));
              if (change) {
                if (choices.pictures || choices.sound)
                  warmMedia(server.bindings.worldMedia, context, async () => saved);
                return { answer: saved, ok: true };
              }
              textOnly = !saved.pictures && !saved.sound;
              if (textOnly && (!server.bindings.worldMedia || !guestTurns.has(request)))
                return { answer: { content: [] }, ok: true };
              selection = saved.pictures ? (saved.sound ? "both" : "pictures") : "sound";
            }
            const asked = literal(
              selection,
              [...CLIENT_PRESENTS, "painting", "strip", "radio", "available"] as const,
              "turnMedia",
            );
            if (asked === "text")
              throw new ContractDecodeError(
                "turnMedia",
                "expected pictures, sound, both, painting, strip, radio or available",
              );
            const shows = literal(presents, CLIENT_PRESENTS, "presents");
            const factory = server.bindings.worldMedia;
            exactKeys(
              record(body, "turn"),
              ["scope", "turnMedia"],
              ["presents", ...(asked === "radio" ? ["clip"] : [])],
              "turn",
            );
            const clip = body.clip;
            if (
              clip !== undefined &&
              (typeof clip !== "string" || !/^(?:[0-9a-f]{64}|turn-[0-9a-f]{32})$/u.test(clip))
            )
              throw new ContractDecodeError("clip", "expected a turn media or radio id");
            const saved = guestTurns.get(request);
            const joined =
              !saved?.replay && asked !== "painting" ? saved?.choices?.turn : undefined;
            if (joined) placeRead("visitorTurn", false);
            const grant = () => server.mediaGrant(scope, context, joined);
            const turn = joined
              ? { ...joined, radio: saved!.radio, focus: undefined }
              : await read(scope, context, asked === "painting");
            if (!turn.ok) return { answer: turn, ok: false };
            // A saved act can predate a change in who or what is visible. Keep the
            // painting and its privacy classification on the same world read.
            const answer =
              saved && asked !== "painting" ? { ...turn.answer, ...saved.view } : turn.answer;
            // A shipped image still uses this viewer’s comparison below.
            const shippedBlocks =
              factory?.settings.shipped &&
              !textOnly &&
              (asked === "painting" || asked === "pictures" || asked === "both") &&
              (shows === "pictures" || shows === "both")
                ? await shippedPainting(factory, scope, answer, grant).catch(() => [
                    notice("Painting", "unavailable"),
                  ])
                : undefined;
            const shipped = shippedBlocks?.some((block) => block.type === "image");
            let audio: TurnAudio;
            if (!textOnly && (asked === "sound" || asked === "both")) audio = "clip";
            if (asked === "radio" && (shows === "both" || shows === "sound")) audio = "radio";
            const look = {
              answer,
              ...(saved?.choices?.observedAt && { observedAt: saved.choices.observedAt }),
              partitionId: turn.partitionId,
              doorSequence: turn.doorSequence,
              ids: idsShown(answer as unknown as TurnAnswer),
            };
            if (textOnly && !saved?.replay && factory && server.bindings.deferTextLook) {
              server.bindings.deferTextLook(scope, context, look);
              return { answer: { content: [] }, ok: true };
            }
            // With both forms, consume the cue and open the comparison together below.
            // Only picture-only turns can defer the write until rendering completes.
            const drawing =
              joined &&
              !server.bindings.comparisonPending?.() &&
              !shippedBlocks &&
              !textOnly &&
              asked === "pictures" &&
              factory &&
              server.bindings.rememberLook;
            // An unchanged view already has a completed comparison. Advance its
            // observation time alongside rendering, even if this render fails.
            const previous = saved?.choices?.previous;
            const unchanged =
              drawing &&
              previous &&
              !previous.before &&
              isDeepStrictEqual(previous.answer, JSON.parse(JSON.stringify(look.answer)));
            let pictured = false;
            let recorded = false;
            const finish = async () => {
              if (!drawing || recorded) return;
              recorded = true;
              return drawing(
                scope,
                context,
                { ...look, picture: pictured || unchanged ? "shown" : true },
                audio,
              );
            };
            const prior = drawing
              ? {
                  ...comparison(saved?.choices?.previous, answer.guestId),
                  door: false,
                  radioDoor: false,
                }
              : !clip &&
                  !saved?.replay &&
                  (asked !== "available" || saved) &&
                  factory &&
                  server.bindings.rememberLook
                ? await server.bindings.rememberLook(
                    scope,
                    context,
                    {
                      ...look,
                      picture: shipped
                        ? "shown"
                        : !textOnly &&
                          (asked === "pictures" ||
                            asked === "both" ||
                            (asked === "painting" && (shows === "both" || shows === "pictures"))),
                    },
                    audio,
                  )
                : undefined;
            if (asked === "available")
              return {
                answer: {
                  version: 1,
                  available: availableMedia(factory, await grant()),
                  content: [],
                },
                ok: true,
              };
            if (textOnly) return { answer: { content: [] }, ok: true };
            const painting =
              shippedBlocks && shipped && factory
                ? [
                    ...shippedBlocks,
                    paintingFacts(factory, {
                      answer,
                      ...(prior?.before && { before: prior.before }),
                      ...(prior?.seen && { seen: prior.seen }),
                    }),
                  ]
                : shippedBlocks;
            if (painting && asked !== "both")
              return { answer: { version: 1, answer, content: painting }, ok: true };
            const rendering = factory
              ? worldTurn(
                  factory,
                  {
                    scope,
                    started,
                    ...(turn.focus && { focus: turn.focus }),
                    shelfPrivacy: turn.shelfPrivacy,
                    holder: JSON.stringify([context.principalId, context.personaId]),
                    grant,
                    presents: shows,
                    answer,
                    ...(prior?.before && { before: prior.before }),
                    ...(prior?.seen && { seen: prior.seen }),
                    ...(prior?.before && {
                      comparison: { ...look, picture: { shownSince: prior.before } },
                    }),
                    collected: async (original) => {
                      await server.bindings.rememberLook?.(scope, context, original, undefined);
                    },
                    pictured: () => {
                      pictured = true;
                    },
                    ...(turn.hearing &&
                      (asked === "radio" ? prior?.radioDoor : prior?.door) && { door: true }),
                    radio: saved?.radio ?? turn.radio,
                    ...(saved && { sourceEvents: saved.sourceEvents }),
                    ...(clip && { clip }),
                    story: () => story(server.bindings.worldCommands!, scope, context),
                    players: () => comicPlayers(server.bindings.worldCommands!, scope, context),
                    automatic: asked === "radio",
                  },
                  painting ? "sound" : asked,
                )
              : {
                  content: [notice("Pictures and sound", "off", "Media is off.")],
                };
            const [media] = await Promise.all([rendering, unchanged ? finish() : undefined]);
            if (drawing) await finish();
            else if (pictured && prior?.before)
              await server.bindings.rememberLook!(
                scope,
                context,
                { ...look, picture: { shownSince: prior.before } },
                undefined,
              );
            return {
              answer: {
                version: 1,
                ...(!clip && { answer }),
                ...media,
                ...(painting && { content: [...painting, ...media.content] }),
              },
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
