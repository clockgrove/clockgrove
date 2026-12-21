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

/** The world's text for each perception, oldest first. */
export async function readGuestPerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
): Promise<{
  readonly version: 1;
  readonly perceived: readonly string[];
  readonly speech: readonly GuestSpeech[];
}> {
  const { personaId, worldMembershipId } = context;
  if (!personaId || !worldMembershipId || !isWorldGuest(context))
    throw new AuthorizationRefusedError("only a shared guest reads its perceptions here");
  const authorization = worldAuthorization(context);
  const stored = await reader.hydrate(authorization, scope);
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const head = stored.coveredHeadSequence;
  const after = await guestScenePosition(client, authorization, place);
  const perceived: string[] = [];
  const heard: GuestSpeech[] = [];
  if (after !== null && after < head) {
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
      { after, stored, describe: false, cues: [], ...(artifacts && { artifacts }) },
    );
    for (const frame of frames) {
      if (frame.type === "perception_gap") {
        perceived.push("Some of what happened here passed you by.");
        continue;
      }
      if (frame.type !== "perception") continue;
      const speech = "speech" in frame ? frame.speech : undefined;
      if (speech === undefined) perceived.push(frame.description);
      else
        heard.push({
          speaker: publicVisitor(speech.speakerPersonaId),
          kind: speech.kind,
          text: speech.text,
        });
    }
    await advanceGuestScenePosition(client, authorization, place, head);
  }
  return { version: 1, perceived, speech: heard };
}
