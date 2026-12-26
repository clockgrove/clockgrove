// Worlds people start from a town's pack and enter by invitation (issue 2165). A private world is an
// ordinary world: these routes start one, let people in and set the operator's rule. Everything
// done inside one goes through the routes a town has, under the private world's own scope.

import {
  type EnteredWorld,
  type PackBirth,
  ProvisioningCaseConflictError,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  startWorld,
  storedPackBirth,
  WORLD_ENTRIES,
  WORLD_TIMES,
  type WorldEntry,
  WorldStartRefusedError,
  type WorldStartRule,
  type WorldTime,
} from "@clockgrove/application";
import { ContractDecodeError, decodeObservationRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { isGuestPrincipal } from "./guest-shared.js";
import type { RuntimeScope } from "./types.js";
import { PostgreSqlCommandOwner, worldAuthorization } from "./world-commands.js";

export const PRIVATE_WORLD_ROUTES = {
  "/v1/runtime/private-worlds/carryover": "carryover",
  "/v1/runtime/private-worlds/start": "start",
  "/v1/runtime/private-worlds/enter": "enter",
  "/v1/runtime/private-worlds/invite": "invite",
  "/v1/runtime/private-worlds/remove": "remove",
  "/v1/runtime/private-worlds/rule": "rule",
} as const;
export type PrivateWorldAction = (typeof PRIVATE_WORLD_ROUTES)[keyof typeof PRIVATE_WORLD_ROUTES];

type Way = { readonly invitation: string } | { readonly worldId: string };

export interface PrivateWorldsPort {
  /** Starts the caller's own world from the town's pack; the same `key` again answers the same world. */
  start(
    town: RuntimeScope,
    context: TrustedExecutionContext,
    key: string,
    entry: WorldEntry,
    /** How its time runs, where the pack leaves that to the starter; absent, as the pack says. */
    time?: WorldTime,
  ): Promise<EnteredWorld>;
  remove(scope: RuntimeScope, context: TrustedExecutionContext, personId: string): Promise<boolean>;
  carryover(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    gameId: string,
    text: string,
  ): Promise<boolean>;
  enter(context: TrustedExecutionContext, way: Way): Promise<EnteredWorld | undefined>;
  /**
   * A member came back to the world they name: a private one lives through the time it rested. While
   * too much of it is left, `WorldCatchingUpError`.
   */
  arrive(scope: RuntimeScope, context: TrustedExecutionContext): Promise<void>;
  invite(
    context: TrustedExecutionContext,
    worldId: string,
    kind: EnteredWorld["as"],
    invitation: string,
  ): Promise<"invited" | "refused" | "one">;
  configure(context: TrustedExecutionContext, worldId: string, rule: WorldStartRule): Promise<void>;
}

/** The town whose birth this isolate last read, seeded once: a deployment serves one town. */
let prepared: { readonly town: string; readonly pack: Promise<PackBirth> } | undefined;

function townPack(client: PostgreSqlClient, town: RuntimeScope): Promise<PackBirth> {
  const { tenantId, worldId, timelineId } = town;
  const name = JSON.stringify([tenantId, worldId, timelineId]);
  if (prepared?.town !== name) {
    const pack = (async () => {
      const authorization = await new PostgreSqlWorldOwnerReader(client).autonomousAuthorization(
        town,
      );
      if (authorization === undefined) throw new Error("the town is not ready");
      const stored = await new PostgreSqlKeptWorldStore(client).readTown(authorization, {
        worldId,
        timelineId,
      });
      return storedPackBirth(stored, decodeResource);
    })();
    const reading = { town: name, pack };
    prepared = reading;
    pack.catch(() => {
      if (prepared === reading) prepared = undefined;
    });
  }
  return prepared!.pack;
}

export function privateWorldsPort(
  withClient: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>,
  /** Starts the world's own alarm again (`SpaceDO.attend`). */
  attend: (scope: RuntimeScope) => Promise<void>,
  /** Runs the work its time has made due (`SpaceDO.liveThrough`). */
  liveThrough: (scope: RuntimeScope, context: TrustedExecutionContext) => Promise<void>,
): PrivateWorldsPort {
  const store = <T>(operation: (store: PostgreSqlKeptWorldStore) => Promise<T>) =>
    withClient((client) => operation(new PostgreSqlKeptWorldStore(client)));
  // Whoever is let in is in, whatever becomes of the alarm: their first act sets it as well.
  const attended = async (tenantId: string, entered: EnteredWorld | undefined) => {
    if (entered !== undefined)
      await attend({ tenantId, ...scopeOf(entered) } as RuntimeScope).catch((error: unknown) =>
        console.error("private world alarm not set", error instanceof Error ? error.name : ""),
      );
    return entered;
  };
  const letIn = (context: TrustedExecutionContext, way: Way) =>
    store((kept) => kept.enter(worldAuthorization(context), way));
  return {
    remove: (scope, context, personId) =>
      withClient((client) =>
        new PostgreSqlCommandOwner(client).removePlayer(scope, context, personId),
      ),
    carryover: (scope, context, gameId, text) =>
      withClient((client) =>
        withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
          const { rows } = await client.query(
            "SELECT clockgrove.leave_game_writing($1,$2,$3,$4,$5,$6) AS written",
            [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, gameId, text],
          );
          return (rows[0] as { written: boolean }).written;
        }),
      ),
    start: async (town, context, key, entry, time) => {
      const entered = await withClient(async (client) => {
        const authorization = worldAuthorization(context);
        const { principalId } = context;
        const kept = new PostgreSqlKeptWorldStore(client);
        const pack = await townPack(client, town);
        const born = await startWorld(
          {
            authorization,
            caseId: `world-start:${sha256Hex(canonicalBytes([town.worldId, principalId, key]))}`,
            keeper: { personId: principalId, guest: isGuestPrincipal(principalId) },
            pack,
            from: { townWorldId: town.worldId, entry },
            ...(time !== undefined && { time }),
          },
          kept,
        );
        const entered = await kept.enter(authorization, { worldId: born.worldId });
        if (entered === undefined || entered.as === "oversee")
          throw new Error("a started world did not let its keeper in");
        await new PostgreSqlCommandOwner(client).followClock(
          { ...town, ...scopeOf(entered) } as RuntimeScope,
          town,
        );
        return entered;
      });
      await attended(town.tenantId, entered);
      return entered;
    },
    enter: async (context, way) => {
      const entered = await letIn(context, way);
      // An owner's views of a world are no place in it: they come in as anyone does.
      return attended(context.tenantId, entered?.as === "oversee" ? undefined : entered);
    },
    arrive: async (scope, context) => {
      const { worldId, timelineId } = scope;
      if (timelineId.startsWith("branch:")) return;
      if (await letIn(context, { worldId })) await liveThrough(scope, context);
    },
    invite: (context, worldId, kind, invitation) =>
      store((kept) => kept.invite(worldAuthorization(context), worldId, kind, invitation)),
    configure: (context, worldId, rule) =>
      store((kept) => kept.configure(worldAuthorization(context), worldId, rule)),
  };
}

const scopeOf = ({ worldId, timelineId, spaceId }: EnteredWorld) => ({
  worldId,
  timelineId,
  spaceId,
});

/** The words of a new invitation: 24 random bytes, so nobody guesses one. Only their digest is stored. */
function newInvitation(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

const FIELDS: Record<PrivateWorldAction, readonly string[]> = {
  carryover: ["gameId", "text"],
  start: ["key", "entry", "time"],
  remove: ["personId"],
  enter: ["invitation", "privateWorldId"],
  invite: ["kind"],
  rule: ["worldsPerPerson", "guestIdleDays", "personIdleDays"],
};

function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (!choices.includes(value as T))
    throw new ContractDecodeError(field, `expected ${choices.join(" or ")}`);
  return value as T;
}

function words(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "" || value.length > 256)
    throw new ContractDecodeError(field, "expected 1 to 256 characters");
  return value;
}

function count(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100_000)
    throw new ContractDecodeError(field, "expected a whole number from 1");
  return value;
}

/** The scope every private-world body names, apart from the action's own fields. */
export function decodePrivateWorldBody(action: PrivateWorldAction, body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new ContractDecodeError("body", "expected an object");
  const fields: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(body))
    (FIELDS[action].includes(name) ? fields : rest)[name] = value;
  const { version: _version, ...scope } = decodeObservationRequest(rest);
  return { scope: scope as RuntimeScope, fields };
}

export async function privateWorldAnswer(
  action: PrivateWorldAction,
  { scope, fields }: ReturnType<typeof decodePrivateWorldBody>,
  context: TrustedExecutionContext,
  port: PrivateWorldsPort,
  note: {
    authorization: RuntimeAuthorizationResult;
    outcome?: RuntimeLogOutcome;
  },
): Promise<Response> {
  const answer = (status: number, body: unknown) => {
    note.outcome = status < 300 ? "committed" : "refused";
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  };
  const refuse = (status: number, error: string, reason: string) =>
    answer(status, { error, reason });
  const inside = (entered: EnteredWorld) => ({
    world: { tenantId: scope.tenantId, ...scopeOf(entered) },
    as: entered.as,
    entry: entered.entry,
  });
  if (action === "remove") {
    return (await port.remove(scope, context, words(fields.personId, "personId")))
      ? answer(200, { removed: true })
      : refuse(403, "removal-refused", "You cannot remove that player.");
  }
  if (action === "carryover") {
    const written = await port.carryover(
      scope,
      context,
      words(fields.gameId, "gameId"),
      fields.text as string,
    );
    return written
      ? answer(200, { ok: true })
      : refuse(409, "writing-refused", "You cannot leave that writing for this game.");
  }
  if (action === "start") {
    const key = words(fields.key, "key");
    const entry = choice(fields.entry ?? "invited", WORLD_ENTRIES, "entry");
    const time = fields.time === undefined ? undefined : choice(fields.time, WORLD_TIMES, "time");
    try {
      const entered = await port.start(scope, context, key, entry, time);
      if (entered.entry === "one") return answer(200, inside(entered));
      const invitation = newInvitation();
      await port.invite(context, entered.worldId, "play", invitation);
      return answer(200, { ...inside(entered), invitation });
    } catch (error) {
      if (error instanceof ProvisioningCaseConflictError)
        return refuse(409, "key-used", "That key already started a world, and not one like this.");
      if (!(error instanceof WorldStartRefusedError)) throw error;
      return refuse(409, error.code.toLowerCase().replaceAll("_", "-"), error.message);
    }
  }
  if (action === "enter") {
    if ((fields.invitation === undefined) === (fields.privateWorldId === undefined))
      throw new ContractDecodeError("invitation", "expected an invitation or a privateWorldId");
    const entered = await port.enter(
      context,
      fields.invitation === undefined
        ? { worldId: words(fields.privateWorldId, "privateWorldId") }
        : { invitation: words(fields.invitation, "invitation") },
    );
    return entered === undefined
      ? refuse(403, "not-invited", "That invitation is not to a world you can enter now.")
      : answer(200, {
          ...inside(entered),
          ...(fields.invitation !== undefined &&
            entered.as === "play" && {
              skipQuestion:
                "If time moves with play, may the others skip ahead without you? Answer with allowSkip on visitor.join or change it later with visitor.wait.",
            }),
        });
  }
  if (action === "invite") {
    const kind = choice(fields.kind ?? "play", ["play", "watch"] as const, "kind");
    const invitation = newInvitation();
    const invited = await port.invite(context, scope.worldId, kind, invitation);
    if (invited === "refused")
      return refuse(403, "not-yours", "Only the person who started this world may invite others.");
    if (invited === "one")
      return refuse(409, "one-person", "This world was started for one person alone.");
    return answer(200, { kind, invitation });
  }
  await port.configure(context, scope.worldId, {
    worldsPerPerson: count(fields.worldsPerPerson, "worldsPerPerson"),
    ...(fields.guestIdleDays !== undefined && {
      guestIdleDays: count(fields.guestIdleDays, "guestIdleDays"),
    }),
    ...(fields.personIdleDays !== undefined && {
      personIdleDays: count(fields.personIdleDays, "personIdleDays"),
    }),
  });
  return answer(200, { ok: true });
}
