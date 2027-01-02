import { decodeBrowserScope } from "@clockgrove/contracts";
import type { LivingInputs } from "@clockgrove/contracts/client";
import { jwtVerify, SignJWT } from "jose";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import { admissionChecks } from "../play-caller.js";
import { introduction } from "./game-goals.js";
import { inWorld, playerWorlds } from "./player-worlds.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, list } from "./schema.js";
import { join, joinAtPlace } from "./shared-join.js";
import { encoder, SharedRefusal, sharedScope } from "./shared-play.js";

const worldNamePurpose = "Use these three words to find this private world again.";

type Player = Pick<GuestToolContext, "shared" | "member" | "visit">;

async function joinPrivate(
  context: Player,
  token: string,
  fresh: boolean,
  allowSkip?: boolean,
  name?: string,
) {
  const checks = admissionChecks();
  if (!context.visit || !checks?.entry || !checks.door?.play?.home)
    return join(context.shared, token, allowSkip, name, context.member);
  return joinAtPlace(context.visit, token, fresh, checks.entering === "join", allowSkip, name);
}

/** A guest of the town, new or `resume`d, before they start or enter a world of their own. */
async function townGuest(context: Player, resume?: string, destination?: Fields) {
  const {
    shared: { required, charge },
    member,
  } = context;
  if (member) return { token: resume ?? "world", town: destination ?? (await member.home()) };
  const identity =
    resume === undefined
      ? await required("games", GUEST_PATH, undefined, {})
      : await required("games", GUEST_PATH, resume);
  let token = resume ?? String(identity.token);
  const town = destination ?? sharedScope(identity.town ?? identity.scope);
  const scope = sharedScope(identity.scope);
  const sameTown = town.tenantId === scope.tenantId && town.worldId === scope.worldId;
  if (
    town.tenantId !== scope.tenantId ||
    (sameTown && (town.timelineId !== scope.timelineId || town.spaceId !== scope.spaceId))
  )
    token = await inWorld(context, token, { world: town });
  const checks = admissionChecks();
  if (checks?.entering) {
    checks.town = decodeBrowserScope(town);
  }
  // A private token in the target tenant already has town membership.
  if (town.tenantId !== scope.tenantId || sameTown)
    await required("runtime", GUEST_JOIN_ROUTE, token, { ...town, privateEntry: true });
  await charge(token);
  if (checks?.door?.play?.removed)
    throw new SharedRefusal({
      ok: false,
      status: 403,
      error: "player-removed",
      reason: "You were removed from this world.",
    });
  return { token, town };
}

/** A refusal after the guest was admitted carries their token, so the same guest can try again. */
async function carrying<T>(token: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SharedRefusal && error.body.token === undefined)
      throw new SharedRefusal({ ...error.body, token });
    throw error;
  }
}

type Entry = {
  name?: string;
  token?: string;
  invitation?: string;
  worldId?: string;
  allowSkip?: boolean;
};

async function entryTown(
  { shared, entryHome }: GuestToolContext,
  invitation?: string,
  worldId?: string,
) {
  if (!entryHome || (invitation === undefined && worldId === undefined)) return;
  const { homes } = await shared.required("games", "/internal/guest-scope");
  const towns = list(homes);
  if (towns.length < 2) return;
  const target = await entryHome(
    towns.map((home) => String(home.tenantId)),
    invitation !== undefined ? { invitation } : { worldId: String(worldId) },
  );
  const home =
    target &&
    towns.find((home) => home.tenantId === target.tenantId && home.worldId === target.worldId);
  return home && sharedScope(home);
}

/** Retain the entry policy and admission checks when resuming a listed private world. */
export async function enterWorld(
  shared: Player["shared"],
  { token: resume, name, invitation, worldId, allowSkip }: Entry,
  context: GuestToolContext,
  selected?: Fields,
): Promise<Fields> {
  const { token, town } =
    selected && resume
      ? { token: resume, town: sharedScope(selected.home) }
      : await townGuest(context, resume, await entryTown(context, invitation, worldId));
  return carrying(token, async () => {
    const entered = await shared.required("runtime", "/v1/runtime/private-worlds/enter", token, {
      version: 1,
      ...town,
      ...(invitation !== undefined && { invitation }),
      ...(worldId !== undefined && { privateWorldId: worldId }),
    });
    if (resume && worldId && entered.as === "play") {
      const current =
        selected ??
        (await playerWorlds(context, token, town)).find((world) => world.worldId === worldId);
      if (current) entered.world = sharedScope({ ...current, tenantId: town.tenantId });
    }
    const bound = await inWorld(context, token, entered);
    const { world, as, entry } = entered;
    if (as === "play")
      return {
        world,
        worldName: entered.worldName,
        worldNamePurpose,
        as,
        entry,
        ...(entered.skipQuestion && allowSkip === undefined
          ? {
              skipQuestion:
                "If time moves with play, may the others skip ahead without you? Use `sleep` with allowSkip to answer.",
            }
          : {}),
        ...(await joinPrivate(
          context,
          bound,
          resume === undefined && !context.member,
          allowSkip,
          name,
        ).catch((error: unknown) => {
          if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
          throw error;
        })),
      };
    const scope = await shared.authorizedScope(bound);
    const look = await shared.lookAt(bound, scope, { joining: true });
    return {
      world,
      as,
      entry,
      worldName: entered.worldName,
      worldNamePurpose,
      token: bound,
      title: introduction(look, undefined).title,
      narrator: look.narrator ?? null,
      look,
      ...(await shared.perceptions(bound, scope)),
    };
  });
}

// A successful restart removes the source from playerWorlds. Keep the issuer's
// town with the ticket so a lost reply can be recovered from the replacement.
const restartType = "clockgrove-play-restart+jwt";

async function restartDestination(
  shared: Player["shared"],
  key: string,
  id: string,
  confirmation: string,
) {
  const refused = new SharedRefusal({ ok: false, status: 409, error: "change-refused" });
  const { payload } = await jwtVerify(confirmation, encoder.encode(key), {
    algorithms: ["HS256"],
    typ: restartType,
    subject: id,
  }).catch(() => {
    throw refused;
  });
  const { homes } = await shared.required("games", "/internal/guest-scope");
  const home = list(homes).find(
    ({ tenantId, worldId }) => tenantId === payload.tenantId && worldId === payload.worldId,
  );
  if (!home || typeof payload.ticket !== "string") throw refused;
  return { town: sharedScope(home), ticket: payload.ticket };
}

export async function startWorld(
  shared: Player["shared"],
  resume: string | undefined,
  name: string | undefined,
  args: LivingInputs["play_start"],
  context: GuestToolContext,
): Promise<Fields> {
  const { entry, time, key: chosen, operation, privateWorldId, confirmation } = args;
  // A key is its player's own. One who has no token yet would be someone new on every repeat, and
  // each would start another world: they get their token first, and nothing is started.
  if (chosen !== undefined && resume === undefined)
    throw new SharedRefusal({
      ok: false,
      status: 409,
      error: "token-needed",
      reason: "Nothing was started. Call again with this token and the same key.",
      token: (await shared.required("games", GUEST_PATH, undefined, {})).token,
    });
  const restartKey = operation === "restart" && privateWorldId && shared.retrySecret;
  const replay =
    restartKey && privateWorldId && confirmation !== undefined
      ? await restartDestination(shared, restartKey, privateWorldId, confirmation)
      : undefined;
  const kept =
    !replay && operation && privateWorldId && resume
      ? (await playerWorlds(context, resume)).find((world) => world.worldId === privateWorldId)
      : undefined;
  if (replay && resume) await shared.charge(resume);
  const home = replay?.town ?? (kept && sharedScope(kept.home));
  const { token, town } =
    home && resume ? { token: resume, town: home } : await townGuest(context, resume);
  return carrying(token, async () => {
    const started = await shared.required("runtime", "/v1/runtime/private-worlds/start", token, {
      version: 1,
      ...town,
      ...(operation !== undefined ? { operation } : { key: chosen ?? crypto.randomUUID() }),
      ...(privateWorldId !== undefined && { privateWorldId }),
      ...(confirmation !== undefined && { confirmation: replay?.ticket ?? confirmation }),
      ...(entry !== undefined && { entry }),
      ...(time !== undefined && { time }),
    });
    if (restartKey && privateWorldId && started.status === "confirm") {
      const confirmation = await new SignJWT({
        tenantId: town.tenantId,
        worldId: town.worldId,
        ticket: started.confirmation,
      })
        .setProtectedHeader({ alg: "HS256", typ: restartType })
        .setSubject(privateWorldId)
        .sign(encoder.encode(restartKey));
      return { ...started, confirmation, token };
    }
    if (started.status !== undefined) return { ...started, token };
    const { world, invitation } = started;
    const own = {
      world,
      worldName: started.worldName,
      worldNamePurpose,
      entry: started.entry,
      ...(invitation !== undefined && { invitation, validUntil: started.validUntil }),
    };
    let bound = token;
    try {
      bound = await inWorld(context, token, started);
      return {
        ...own,
        ...(await joinPrivate(context, bound, !!admissionChecks()?.created, undefined, name)),
      };
    } catch (error) {
      await admissionChecks()?.recoverClock?.();
      // The world stands without its starter: they go on in it, rather than start another.
      if (error instanceof SharedRefusal)
        throw new SharedRefusal({ ...own, token: bound, ...error.body });
      throw error;
    }
  });
}
