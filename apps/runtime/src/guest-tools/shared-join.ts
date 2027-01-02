import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import { admissionChecks, playChecks } from "../play-caller.js";
import { gameGoals, goalsOf, introduction } from "./game-goals.js";
import { lookForPlay } from "./play.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, message } from "./schema.js";
import { type SharedPlay, SharedRefusal, sharedScope } from "./shared-play.js";

export async function joinAtPlace(
  visit: NonNullable<GuestToolContext["visit"]>,
  token: string,
  fresh: boolean,
  remember: boolean,
  allowSkip?: boolean,
  name?: string,
) {
  const reply = await visit("private_join", { token, name, allowSkip, fresh, remember });
  const value = message(reply.structuredContent) ?? {};
  if (reply.isError) throw new SharedRefusal(value);
  const checks = admissionChecks();
  if (checks) checks.joined = true;
  return value;
}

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
  destination?: { personaId: string; fresh: boolean } | GuestToolContext["visit"],
) {
  const { required, charge, command, lookAt, perceptions } = shared;
  const entered = typeof destination === "function" ? undefined : destination;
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
  const admitted =
    entered ??
    (await required("runtime", GUEST_JOIN_ROUTE, token, scope).catch((error: unknown) => {
      if (error instanceof SharedRefusal && error.body.error === "guests-not-shared")
        throw new SharedRefusal(error.body, token);
      throw error;
    }));
  try {
    // A private pass can belong to a watcher, who cannot issue visitor.join.
    if (
      typeof resume === "object" &&
      identity.town &&
      sharedScope(identity.town).worldId !== scope.worldId
    ) {
      const look = await lookAt(token, scope, { joining: true });
      if (look.watching)
        return {
          token,
          world: scope,
          as: "watch",
          title: introduction(look, undefined).title,
          narrator: look.narrator ?? null,
          look,
          ...(await perceptions(token, scope)),
        };
    }
    if (typeof destination === "function" && admissionChecks())
      return await joinAtPlace(
        destination,
        token,
        existing === undefined && !member,
        true,
        allowSkip,
        name,
      );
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
        ...((joined.code === "personal-details" || joined.code === "abuse") && {
          outcome: joined.outcome,
          kinds: joined.kinds,
          ...(joined.confirmation !== undefined && { confirmation: joined.confirmation }),
          correction: joined.correction,
        }),
      });
    // Keep the joining look's physical cut, but consume news only after goals succeed.
    const checks = playChecks();
    if (checks && entered) {
      delete checks.returned;
      checks.returning = !entered.fresh;
    }
    const look = await lookForPlay(
      shared,
      token,
      scope,
      { joining: true },
      entered ? true : undefined,
    );
    const games = entered && playChecks()?.joinGames;
    const playing = games ? goalsOf(games) : await gameGoals(shared.observe, token, scope);
    const { title, about } = introduction(look, playing.goals);
    const question = message(look.condition)?.harmQuestion;
    const { opening, ...unread } = await perceptions(token, scope, entered ? look : undefined, {
      entering: true,
    });
    // Someone new has nothing here yet. A return stands even when its account cannot be read.
    const back: Fields =
      entered?.fresh || (existing === undefined && !member)
        ? {}
        : (checks?.returned ??
          (await shared
            .observe("/v1/runtime/visitors/away", token, scope)
            .catch((): Fields => ({}))));
    if (entered && checks) checks.joined = false;
    return {
      ...(title && { title }),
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
        playing.gameOver ??
        (about ? about + " " : typeof opening === "string" ? opening + " " : "") +
          "Look around to see the people, things and exits here. Wait to hear what happens next. You can also greet everyone, whisper to one person or take a listed exit." +
          (typeof question === "string" ? " " + question : ""),
      look,
      ...unread,
      ...(message(back.away) && { away: back.away }),
    };
  } catch (error) {
    if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
    throw error;
  }
}
