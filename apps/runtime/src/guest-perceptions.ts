// What a shared guest perceived since its last MCP call (issue 1761): the world's own scene
// perceptions, as a live scene delivers them, read from the guest's last reported place through the
// partition's head. The server stores the last consumed sequence, including private hearings.

import { type ArtifactStore, AuthorizationRefusedError } from "@clockgrove/application";
import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  advanceGuestScenePosition,
  guestScenePosition,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { isWorldGuest, publicVisitor, worldAuthorization } from "./world-commands.js";

interface GuestSpeech {
  readonly speaker: ReturnType<typeof publicVisitor>;
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
}

const itemVerbs = { say: "said", emote: "emoted", whisper: "whispered" } as const;

interface PerceivedEvent {
  eventId: string;
  category: string;
  text: string;
}

interface Evidence extends PerceivedEvent {
  reasonCode: string;
  modality: string;
  cause: string | undefined;
}

function openEvents(evidence: Map<string, Evidence>, ids: readonly string[]) {
  // Resolve every hop against the listener's projection. Hidden and unknown ids are indistinguishable.
  const events = [];
  for (const id of new Set(ids)) {
    const event = evidence.get(id);
    if (!event) continue;
    const { cause, reasonCode, modality, ...visible } = event;
    const causes: PerceivedEvent[] = [];
    const seen = new Set([id]);
    let parent = cause && evidence.get(cause);
    while (parent && !seen.has(parent.eventId)) {
      seen.add(parent.eventId);
      const { eventId, category, text } = parent;
      causes.push({ eventId, category, text });
      parent = parent.cause && evidence.get(parent.cause);
    }
    events.push({ ...visible, why: { reasonCode, modality, causes } });
  }
  return events;
}

/** The world's text for each perception, oldest first. */
export async function readGuestPerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  eventIds?: readonly string[],
) {
  const { personaId, worldMembershipId } = context;
  if (!personaId || !worldMembershipId || !isWorldGuest(context))
    throw new AuthorizationRefusedError("only a shared guest reads its perceptions here");
  const authorization = worldAuthorization(context);
  const stored = await reader.hydrate(authorization, scope);
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const head = stored.coveredHeadSequence;
  const consumed = await guestScenePosition(client, authorization, place);
  const after = eventIds ? 0n : consumed;
  const items: { category: string; text: string; eventIds: string[] }[] = [];
  const evidence = new Map<string, Evidence>();
  const perceived: string[] = [];
  const heard: GuestSpeech[] = [];
  if (consumed !== null && after !== null && after < head) {
    let admitted = !eventIds;
    const { frames } = await readScenePerceptions(
      client,
      reader,
      context,
      {
        principalId: context.principalId,
        acknowledgedRevision: null,
        connectionVersion: 1,
        audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
      },
      {
        after,
        stored,
        describe: false,
        cues: [],
        ...(artifacts && { artifacts }),
        guestEvidence: {
          joined(sequence) {
            if (sequence <= consumed) admitted = true;
          },
          perceived(frame, sequence, source, category) {
            if (!admitted || (eventIds && sequence > consumed)) return;
            const speech = "speech" in frame ? frame.speech : undefined;
            const text = speech
              ? `${speech.speakerPersonaId} ${itemVerbs[speech.kind]}: ${speech.text}`
              : frame.description;
            const { eventId, causationId } = source;
            if (eventIds) {
              evidence.set(eventId, {
                eventId,
                category,
                text,
                cause: causationId,
                reasonCode: frame.reasonCode,
                modality: frame.modality,
              });
            } else {
              items.push({ category, text, eventIds: [eventId] });
              if (speech === undefined) perceived.push(frame.description);
              else
                heard.push({
                  speaker: publicVisitor(speech.speakerPersonaId),
                  kind: speech.kind,
                  text: speech.text,
                });
            }
          },
        },
      },
    );
    if (!eventIds) {
      if (frames.some((frame) => frame.type === "perception_gap"))
        perceived.unshift("Some of what happened here passed you by.");
      await advanceGuestScenePosition(client, authorization, place, head);
    }
  }
  return {
    version: 1 as const,
    perceived,
    speech: heard,
    items,
    ...(eventIds && { events: openEvents(evidence, eventIds) }),
  };
}
