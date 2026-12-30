import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import { gameGoals } from "./game-goals.js";
import type { GuestToolContext } from "./registry.js";
import { FILE_WORDS, type Fields, message, text } from "./schema.js";
import { defineSharedTool, type SharedPlay, SharedRefusal, sharedScope } from "./shared-play.js";

/**
 * Joins as a new guest, or resumes `token`'s admission. A refusal once the guest is admitted
 * carries the token, so the same guest (and its one place in the world's guest cap) can try again.
 */
export async function join(
  shared: SharedPlay,
  resume?: string | { passToken: string },
  allowSkip?: boolean,
  name?: string,
  member?: GuestToolContext["member"],
) {
  const { required, charge, command, lookAt, perceptions, placeActions } = shared;
  const existing = typeof resume === "object" ? resume.passToken : resume;
  const identity = member
    ? {
        scope: await shared.authorizedScope(existing ?? "world"),
        token: "world",
        town: await member.home(),
      }
    : existing === undefined
      ? await required("games", GUEST_PATH, undefined, {})
      : await required("games", GUEST_PATH, existing);
  const token = existing ?? String(identity.token);
  const scope = sharedScope(identity.scope);
  const admitted = await required("runtime", GUEST_JOIN_ROUTE, token, scope);
  try {
    // A private pass can belong to a watcher, who cannot issue visitor.join.
    if (
      typeof resume === "object" &&
      identity.town &&
      sharedScope(identity.town).worldId !== scope.worldId
    ) {
      const look = await lookAt(token, scope);
      if (look.watching)
        return {
          token,
          world: scope,
          as: "watch",
          narrator: look.narrator ?? null,
          look,
          ...(await perceptions(token, scope)),
        };
    }
    await charge(token);
    const joined = await command(token, scope, "join", {
      ...(allowSkip !== undefined && { allowSkip }),
      ...(name !== undefined && { name }),
    });
    // Back while an act they gave before still runs, they join once it ends.
    if (joined.status !== "committed" && joined.status !== "waiting")
      throw new SharedRefusal({
        ok: false,
        status: 409,
        error: joined.code,
        reason: joined.reason,
        ...(joined.retry !== undefined && { retry: joined.retry }),
        // What a name held for personal details needs to be sent again.
        ...(joined.code === "personal-details" && {
          outcome: joined.outcome,
          kinds: joined.kinds,
          ...(joined.confirmation !== undefined && { confirmation: joined.confirmation }),
          correction: joined.correction,
        }),
      });
    const look = await lookAt(token, scope);
    const playing = await gameGoals(shared.observe, token, scope);
    const question = message(look.condition)?.harmQuestion;
    const { opening, ...unread } = await perceptions(token, scope, undefined, { entering: true });
    // Someone new has nothing here yet. A return stands even when its account cannot be read.
    const back: Fields =
      existing === undefined && !member
        ? {}
        : await shared.observe("/v1/runtime/visitors/away", token, scope).catch((): Fields => ({}));
    return {
      ...(opening !== undefined && { opening }),
      token,
      personaId: admitted.personaId,
      ...playing,
      ...(joined.status === "waiting" && { outcome: joined }),
      ...("others" in joined && {
        others: joined.others,
        clockChanges: joined.clockChanges,
      }),
      ...("steppedOutBy" in joined && { steppedOutBy: joined.steppedOutBy }),
      narrator: look.narrator ?? null,
      howTo:
        "Look around to see the people, things and exits here. Wait to hear what happens next. You can also greet everyone, whisper to one person or take a listed exit." +
        (typeof question === "string" ? " " + question : ""),
      suggestions: placeActions(look.place.id),
      look,
      ...unread,
      ...(message(back.away) && { away: back.away }),
    };
  } catch (error) {
    if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
    throw error;
  }
}

defineSharedTool({
  name: "shared_join",
  commands: ["visitor.join"],
  description:
    "Join this world's shared space as a guest, beside its other visitors. Returns token (pass it to every later shared call), personaId, howTo, suggestions, the first look, `perceived`, quoted `speech` and ordered `items` with category, eventIds and either text or quoted speech (on a resume, what you perceived since your last call). Refused, with the world's reason, unless the world lets guests in; `outcome` is there only when your return waits for an act you gave before: it says which and when it can start; a refusal after you were admitted carries your token: pass it back as token to try again as the same guest." +
    FILE_WORDS,
  properties: { token: text },
  run: (shared, { token }) => join(shared, token),
  optional: ["token"],
});
