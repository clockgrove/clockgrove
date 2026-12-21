// What a shared guest perceived since its last MCP call (issue 1761): the world's own scene
// perceptions, as a live scene delivers them, read from the guest's last reported place through the
// partition's head. The server keeps that place (the guest's feed checkpoint, naming the last public
// event reported), so a stateless MCP caller never holds a cursor; the first read (at joining)
// starts at the head, so earlier history is never replayed.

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
import { isGuestPersona, worldAuthorization } from "./world-commands.js";

const verbs = { say: "said", emote: "emoted", whisper: "whispered" } as const;

/**
 * The world's text for each perception, oldest first, and the guest's own acts (`acted`: its speech
 * and arrivals, as the journal recorded them), which the guest's MCP call answers as its outcome.
 */
export async function readGuestPerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
): Promise<{
  readonly version: 1;
  readonly perceived: readonly string[];
  readonly acted: readonly string[];
}> {
  const { personaId, worldMembershipId } = context;
  if (!personaId || !worldMembershipId || !isGuestPersona(personaId))
    throw new AuthorizationRefusedError("only a shared guest reads its perceptions here");
  const authorization = worldAuthorization(context);
  const stored = await reader.hydrate(authorization, scope);
  const place = { ...scope, partitionId: stored.partitionId };
  const head = stored.coveredHeadSequence;
  const after = await guestScenePosition(client, authorization, place);
  const perceived: string[] = [];
  const acted: string[] = [];
  if (after !== null && after < head) {
    const { frames, acts = [] } = await readScenePerceptions(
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
    acted.push(...acts);
    for (const frame of frames) {
      if (frame.type === "perception_gap") {
        perceived.push("Some of what happened here passed you by.");
        continue;
      }
      if (frame.type !== "perception") continue;
      const speech = "speech" in frame ? frame.speech : undefined;
      if (speech === undefined) perceived.push(frame.description);
      else perceived.push(`${speech.speakerPersonaId} ${verbs[speech.kind]}: ${speech.text}`);
    }
  }
  if (after === null || after < head)
    await advanceGuestScenePosition(client, authorization, place, head);
  return { version: 1, perceived, acted };
}
