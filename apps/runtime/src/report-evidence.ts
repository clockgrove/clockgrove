import {
  type ArtifactStore,
  AuthorizationRefusedError,
  VISITOR_WRITTEN,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { guestCitation } from "./guest-citations.js";
import { readGuestPerceptions } from "./guest-perceptions.js";
import { UnusableReportMoment } from "./moderation.js";
import type { RuntimeScope } from "./types.js";
import { isWorldWatcher, PostgreSqlCommandOwner } from "./world-commands.js";

// Match the review queue's three preceding moments without retaining the whole recap.
const preceding = 3;

type Moment = {
  eventId: string;
  category: string;
  personId?: string;
  placeId: string;
  simulationTime: string;
  recordedAt?: string;
  text: string;
};

/** Resolve a player's citation against their perceived scene history, keeping journal keys private. */
export async function reportEvidence(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { personId, eventId }: { personId: string; eventId?: string },
) {
  const unavailable = () => new AuthorizationRefusedError("Report subject unavailable");
  if (isWorldWatcher(context) || !context.personaId || personId === context.personaId)
    throw unavailable();

  let placeId: string | undefined;
  let name: string | undefined;
  let selected: { eventId: string; moment: Moment } | undefined;
  let writingOn: string | undefined;
  let readLater: Moment | undefined;
  const before: Moment[] = [];
  await readGuestPerceptions(client, reader, artifacts, scope, context, {
    latest: preceding,
    ...(eventId !== undefined && {
      async cited(journalId: string) {
        if (guestCitation(journalId) !== eventId) return false;
        return withClientTransaction(
          client,
          { authorization: context, begin: "BEGIN READ ONLY" },
          async () => {
            const { rows } = await client.query(
              "SELECT clockgrove.report_before_mute($1,$2,$3) AS heard",
              [scope.tenantId, scope.worldId, journalId],
            );
            return (rows[0] as { heard: boolean }).heard;
          },
        );
      },
    }),
    report(item, frame, source) {
      if (
        selected &&
        (!writingOn ||
          readLater ||
          item.category !== "brought" ||
          frame.detailLevel !== "full" ||
          frame.targetId !== writingOn)
      )
        return;
      const speaker = "speech" in item ? item.speech.speaker : undefined;
      const who =
        "speech" in item ? (speaker?.kind === "visitor" ? speaker.id : undefined) : item.personId;
      const moment: Moment = {
        eventId: guestCitation(source.eventId),
        category: item.category,
        ...(who && { personId: who }),
        placeId: frame.spaceId,
        simulationTime: String(frame.simulationTime),
        ...(source.recordedAt && { recordedAt: source.recordedAt }),
        text: "speech" in item ? item.speech.text : item.text,
      };
      if (selected) {
        // Seeing someone write reveals no words. Only a later play can show the writing.
        readLater = moment;
        return;
      }
      if (who === personId && source.attribution?.personaId === personId) {
        placeId = frame.spaceId;
        if (speaker) name = speaker.name;
        if (eventId === moment.eventId) {
          selected = { eventId: source.eventId, moment };
          if (source.type === VISITOR_WRITTEN && frame.detailLevel === "full")
            writingOn = frame.targetId;
          return;
        }
      }
      // Playback words disappear on erasure. Keep only the occurrence in context.
      if (item.category === "brought" || item.category === "media") moment.text = "";
      before.push(moment);
      if (before.length > preceding) before.shift();
    },
  });
  if (eventId !== undefined && !selected)
    throw new UnusableReportMoment("Report moment unavailable");
  if (!selected) {
    const look = await new PostgreSqlCommandOwner(client, undefined, undefined, reader).look(
      scope,
      context,
    );
    if (look.ok) {
      const visible = look.people?.find((person) => person.id === personId);
      if (visible) {
        placeId = look.spaceId;
        name = visible.name;
      }
    }
  }
  if (!placeId) throw unavailable();
  return {
    ...(selected && { eventId: selected.eventId }),
    evidence: {
      personId,
      ...(name && { name }),
      placeId,
      before,
      ...(selected && { moment: selected.moment }),
      ...(readLater && { readLater }),
    },
  };
}
