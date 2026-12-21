// What a shared guest perceived since its last MCP call (issue 1761): the world's own scene
// perceptions, as a live scene delivers them, read from the guest's last reported place through the
// partition's head. The server stores the last consumed sequence, including private hearings.

import { type ArtifactStore, AuthorizationRefusedError } from "@clockgrove/application";
import { NO_SCENE_INTEREST } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import {
  advanceGuestScenePosition,
  guestScenePosition,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  presentVisitors,
} from "@clockgrove/persistence";
import { jwtVerify, SignJWT } from "jose";
import { nowDate } from "./clock.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { isWorldGuest, PostgreSqlCommandOwner, worldAuthorization } from "./world-commands.js";

const verbs = { say: "said", emote: "emoted", whisper: "whispered" } as const;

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
      else perceived.push(`${speech.speakerPersonaId} ${verbs[speech.kind]}: ${speech.text}`);
    }
    await advanceGuestScenePosition(client, authorization, place, head);
  }
  return { version: 1, perceived };
}

export interface VisitorEventQuery {
  name: string;
  cursor: string | null;
  maxEvents: number;
}

interface VisitorPosition {
  scene: string;
  place: string;
  people: string[];
}

const cursorType = "clockgrove-visitor-events+jwt";
const encoder = new TextEncoder();
const digest = (value: unknown) => sha256Hex(encoder.encode(JSON.stringify(value)));

export async function readVisitorPage(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { name, cursor, maxEvents }: VisitorEventQuery,
  secret: string | undefined,
) {
  const { personaId, worldMembershipId, principalId } = context;
  if (
    !secret ||
    !personaId ||
    !worldMembershipId ||
    !["visitor.speech", "visitor.arrived", "visitor.left", "visitor.place"].includes(name) ||
    !Number.isSafeInteger(maxEvents) ||
    maxEvents < 1 ||
    maxEvents > 1000
  )
    throw new AuthorizationRefusedError("visitor events refused");
  const subject = digest([name, scope, principalId, worldMembershipId, personaId]);
  const key = encoder.encode(secret);
  let previous: VisitorPosition | undefined;
  if (cursor !== null) {
    try {
      const { payload } = await jwtVerify<VisitorPosition>(cursor, key, {
        algorithms: ["HS256"],
        typ: cursorType,
        subject,
      });
      previous = payload;
    } catch {
      throw new AuthorizationRefusedError("visitor cursor refused");
    }
  }
  const look = await new PostgreSqlCommandOwner(client, undefined, undefined, reader).look(
    scope,
    context,
  );
  if (!look.ok) throw new AuthorizationRefusedError("visitor unavailable");
  const authorization = worldAuthorization(context);
  const stored = await reader.hydrate(authorization, scope);
  const attachment = {
    principalId,
    acknowledgedRevision: null,
    connectionVersion: 1 as const,
    audience: { ...scope, privacyClass: "public_scene" as const, interest: NO_SCENE_INTEREST },
  };
  const request = { stored, describe: false, cues: [], ...(artifacts && { artifacts }) };
  const feed = await readScenePerceptions(client, reader, context, attachment, {
    ...request,
    ...(previous && { cursor: previous.scene }),
  });
  if (!feed.cursor) throw new AuthorizationRefusedError("visitor perceptions unavailable");
  // Only weather bands exposed in public_scene (observation.ts), never its advancing clock.
  const { weather, environment } = stored.document.state;
  const position: VisitorPosition = {
    scene: feed.cursor,
    place: digest([
      look.spaceId,
      look.name,
      look.description,
      look.exits,
      look.enterable,
      weather.rainIntensity,
      environment?.lightBand,
      environment?.temperatureBand,
    ]),
    people: [],
  };
  const events: { eventId: string; timestamp: string; data: Record<string, unknown> }[] = [];
  const timestamp = nowDate().toISOString();
  const emit = (id: string, data: Record<string, unknown>) =>
    events.push({ eventId: digest([name, id, data]), timestamp, data });
  let hasMore = false;
  const truncated = feed.frames.some((frame) => frame.type === "perception_gap");
  if (name === "visitor.speech") {
    for (const frame of feed.frames) {
      if (frame.type !== "perception" || !("speech" in frame) || !frame.speech) continue;
      if (events.length === maxEvents) {
        hasMore = true;
        break;
      }
      const { kind, text, speakerPersonaId } = frame.speech;
      emit(frame.cursor, { kind, text, speakerId: speakerPersonaId });
      position.scene = frame.cursor;
    }
    if (!hasMore) position.scene = feed.cursor;
  } else if (name === "visitor.place") {
    if (previous && previous.place !== position.place) emit(feed.cursor, { placeId: look.spaceId });
  } else {
    const { room } = await readScenePerceptions(client, reader, context, attachment, {
      ...request,
      presence: true,
    });
    if (!room || room.spaceId !== look.spaceId)
      throw new AuthorizationRefusedError("visitor room unavailable");
    const visitors = room.canSeeVisitors
      ? await presentVisitors(
          client,
          authorization,
          { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId },
          stored.coveredHeadSequence,
          look.spaceId,
        )
      : [];
    const people = [...visitors, ...room.inhabitants.map((person) => person.id)].sort();
    position.people = people;
    if (previous) {
      const arriving = name === "visitor.arrived";
      const before = new Set(previous.people);
      const current = new Set(people);
      const changes = arriving
        ? people.filter((id) => !before.has(id))
        : previous.people.filter((id) => !current.has(id));
      for (const personId of changes.slice(0, maxEvents)) {
        emit(feed.cursor, { personId });
        if (arriving) before.add(personId);
        else before.delete(personId);
      }
      hasMore = changes.length > maxEvents;
      if (hasMore) position.people = [...before];
    }
  }
  // Only the server may supply a previous roster or a scene position to replay.
  const next = await new SignJWT({ ...position })
    .setSubject(subject)
    .setProtectedHeader({ alg: "HS256", typ: cursorType })
    .sign(key);
  return { events, cursor: next, truncated, hasMore };
}
