import { listedCompany } from "./listed-company.js";
import { playChecks } from "./play-caller.js";
// Worlds people start from a town's pack and enter by invitation (issue 2165). A private world is an
// ordinary world: these routes start one, let people in and set the operator's rule. Everything
// done inside one goes through the routes a town has, under the private world's own scope.

import {
  type EnteredWorld,
  type EntryRefusal,
  type PackBirth,
  ProvisioningCaseConflictError,
  type RuntimeAuthorizationResult,
  type RuntimeLogOutcome,
  type RuntimeMetrics,
  startWorld,
  storedPackBirth,
  WORLD_ENTRIES,
  WORLD_TIMES,
  type WorldEntry,
  type WorldInvitationResult,
  WorldStartRefusedError,
  type WorldStartRule,
  type WorldTime,
} from "@clockgrove/application";
import { ContractDecodeError, decodeObservationRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { guestLabel } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { deletionReceipt } from "./player-history.js";
import type { RuntimeScope } from "./types.js";
import { visitorPolicyOf } from "./visitors.js";
import { PostgreSqlCommandOwner, worldAuthorization } from "./world-commands.js";

// Three spoken words from the stable world identity. Names are labels, never credentials.
function namedWorld(worldId: string) {
  const digest = sha256Hex(canonicalBytes(worldId));
  const name = [0, 4, 8]
    .map(
      (offset) => wordlist[Number.parseInt(digest.slice(offset, offset + 4), 16) % wordlist.length],
    )
    .join(" ");
  return { worldId, name };
}

export const PRIVATE_WORLD_ROUTES = {
  "/v1/runtime/private-worlds/roster": "roster",
  "/v1/runtime/private-worlds/list": "list",
  "/v1/runtime/private-worlds/carryover": "carryover",
  "/v1/runtime/private-worlds/start": "start",
  "/v1/runtime/private-worlds/enter": "enter",
  "/v1/runtime/private-worlds/invite": "invite",
  "/v1/runtime/private-worlds/remove": "remove",
  "/v1/runtime/private-worlds/leave": "leave",
  "/v1/runtime/private-worlds/rule": "rule",
} as const;
export type PrivateWorldAction = (typeof PRIVATE_WORLD_ROUTES)[keyof typeof PRIVATE_WORLD_ROUTES];

const NOT_INVITED: Record<Exclude<EntryRefusal, "removed">, string> = {
  lapsed: "That invitation has lapsed. Each lasts 24 hours. Ask for a new one.",
  withdrawn: "That invitation was withdrawn. Ask for a new one.",
  used: "That invitation was for one person and has been used. Ask for a new one.",
  cancelled: "That invitation ended when someone was removed from the world. Ask for a new one.",
  addressed: "That invitation is for someone else.",
  unknown: "That invitation is unknown here. Check that all of it was copied.",
  left: "You left this world for good. Only a play invitation made after you left lets you back in.",
};

type Way = { readonly invitation: string } | { readonly worldId: string };

type ChangeWorld = {
  operation: "restart" | "give-up";
  privateWorldId: string;
  confirmation?: string;
};
type ChangeAnswer =
  | { status: "confirm"; confirmation: string }
  | { status: "waiting" | "agreed" | "given-up" | "refused" };

export interface Leader {
  id: string;
  name: string;
  self: boolean;
}

/** A person without a chosen name answers to their guest name. */
export function displayLeader(leader: Leader | undefined) {
  if (leader && leader.name === leader.id)
    return { ...leader, name: guestLabel(leader.id) ?? "A visitor" };
  return leader;
}

export interface PrivateWorldsPort {
  roster(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<{ id: string; name: string; leader: boolean; watching?: true }[]>;
  leader(scope: RuntimeScope, context: TrustedExecutionContext): Promise<Leader | undefined>;
  list(
    town: RuntimeScope,
    context: TrustedExecutionContext,
    company?: boolean,
  ): Promise<
    readonly {
      worldId: string;
      name: string;
      timelineId: string;
      spaceId: string;
      keeper: boolean;
      lastVisit: string;
      watching?: true;
      people?: string[] | null;
    }[]
  >;
  /** Starts the caller's own world from the town's pack; the same `key` again answers the same world. */
  start(
    town: RuntimeScope,
    context: TrustedExecutionContext,
    key: string,
    entry: WorldEntry,
    /** How its time runs, where the pack leaves that to the starter; absent, as the pack says. */
    time?: WorldTime,
    change?: ChangeWorld,
  ): Promise<
    | (EnteredWorld & { issued?: { invitation: string; validUntil: string } | undefined })
    | ChangeAnswer
  >;
  remove(scope: RuntimeScope, context: TrustedExecutionContext, personId: string): Promise<boolean>;
  /** Ends the caller's own watch. False: they aren't watching. */
  stopWatching(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    leaveId?: string,
  ): Promise<boolean>;
  carryover(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    gameId: string,
    text: string,
    operation?: string,
  ): Promise<boolean>;
  cancelEntry(scope: RuntimeScope, context: TrustedExecutionContext): Promise<void>;
  enter(
    context: TrustedExecutionContext,
    way: Way,
  ): Promise<EnteredWorld | EntryRefusal | undefined>;
  /**
   * A member came back to the world they name: a private one lives through the time it rested. While
   * too much of it is left, `WorldCatchingUpError`.
   */
  arrive(scope: RuntimeScope, context: TrustedExecutionContext): Promise<void>;
  read?(context: TrustedExecutionContext): Promise<void>;
  invite(
    context: TrustedExecutionContext,
    worldId: string,
    kind: EnteredWorld["as"],
    invitation: string | null,
    scope: RuntimeScope,
    options?: { singleUse?: boolean; personId?: string; starting?: boolean },
  ): Promise<WorldInvitationResult>;
  configure(context: TrustedExecutionContext, worldId: string, rule: WorldStartRule): Promise<void>;
}

/**
 * The town whose birth this isolate last read: a deployment serves one town. Only a completed read
 * is kept. A cancelled Worker request can leave its socket promise pending forever.
 */
type Prepared = { pack: PackBirth; needsPack: boolean };
let prepared: { readonly town: string; readonly source: Prepared } | undefined;

export function hasTownPack({ tenantId, worldId, timelineId }: RuntimeScope) {
  return prepared?.town === JSON.stringify([tenantId, worldId, timelineId]);
}

function entryPlay() {
  const checks = playChecks();
  return checks?.entry && { ...checks.entry, install: checks.install.bind(checks) };
}

async function townPack(client: PostgreSqlClient, town: RuntimeScope): Promise<Prepared> {
  const { tenantId, worldId, timelineId } = town;
  const name = JSON.stringify([tenantId, worldId, timelineId]);
  if (prepared?.town === name) return prepared.source;
  const kept = new PostgreSqlKeptWorldStore(client);
  const entry = playChecks()?.entry;
  const scope = entry?.target.scope;
  const read = async () => {
    if (
      entry?.townBirth &&
      scope?.tenantId === tenantId &&
      scope.worldId === worldId &&
      scope.timelineId === timelineId
    )
      return kept.townInputs(entry.townBirth, { tenantId, worldId, timelineId });
    const authorization = await new PostgreSqlWorldOwnerReader(client).autonomousAuthorization(
      town,
    );
    if (!authorization) throw new Error("the world is not ready");
    return kept.readTown(authorization, { worldId, timelineId });
  };
  const stored = await read();
  const source = { pack: storedPackBirth(stored, decodeResource), needsPack: !stored.shared };
  prepared = { town: name, source };
  return source;
}

export function privateWorldsPort(
  withClient: <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>,
  /** Starts the world's own alarm again (`SpaceDO.attend`). */
  attend: (scope: RuntimeScope, recovered: boolean) => Promise<void>,
  /** Runs the work its time has made due (`SpaceDO.liveThrough`). */
  liveThrough: (scope: RuntimeScope, context: TrustedExecutionContext) => Promise<void>,
  metrics: RuntimeMetrics,
  ready: (scope: RuntimeScope, town: boolean, deadline?: bigint) => Promise<boolean>,
): PrivateWorldsPort {
  const store = <T>(operation: (store: PostgreSqlKeptWorldStore) => Promise<T>) =>
    withClient((client) => operation(new PostgreSqlKeptWorldStore(client)));
  const scheduleAlarm = (scope: RuntimeScope, recovered = false) =>
    attend(scope, recovered).catch((error: unknown) =>
      console.error("private world alarm not set", error instanceof Error ? error.name : ""),
    );
  // Whoever is let in is in, whatever becomes of the alarm: their first act sets it as well.
  const attended = async (tenantId: string, entered: EnteredWorld | undefined) => {
    if (
      entered !== undefined &&
      !(
        entered.as === "play" &&
        playChecks()?.door?.scope?.worldId === entered.worldId &&
        playChecks()?.door?.play?.home
      )
    )
      await scheduleAlarm({ tenantId, ...scopeOf(entered) } as RuntimeScope);
    return entered;
  };
  const letIn = (context: TrustedExecutionContext, way: Way) =>
    store((kept) => kept.enter(worldAuthorization(context), way));
  const endWatch = (
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    personId?: string,
    leaveId?: string,
  ) =>
    withClient((client) =>
      withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
        const { rows } = await client.query("SELECT clockgrove.end_watch($1,$2,$3,$4) AS ended", [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          personId ?? null,
        ]);
        const ended = (rows[0] as { ended: boolean }).ended;
        if (ended && leaveId)
          await client.query("SELECT clockgrove.finish_living_leave($1,$2,$3,$4,$5,$6,$7)", [
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.personaId,
            leaveId,
            "committed",
            null,
          ]);
        return ended;
      }),
    );
  const arrive: PrivateWorldsPort["arrive"] = async (scope, context) => {
    const { worldId, timelineId } = scope;
    if (timelineId.startsWith("branch:")) return;
    // An authorized read for a deletion may need to catch up, but it isn't a return to play.
    if (deletionReceipt in context || (await letIn(context, { worldId })))
      await liveThrough(scope, context);
  };
  return {
    roster: (scope, context) =>
      withClient((client) =>
        withClientTransaction(
          client,
          { begin: "BEGIN READ ONLY", authorization: worldAuthorization(context) },
          async () => {
            const { rows } = await client.query("SELECT * FROM clockgrove.world_roster($1,$2,$3)", [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
            ]);
            return rows.map((row) => {
              const { id, name, leader, watching } = row as {
                id: string;
                name: string | null;
                leader: boolean;
                watching: boolean;
              };
              return {
                id,
                name: name ?? guestLabel(id) ?? "A visitor",
                leader,
                ...(watching && { watching }),
              };
            });
          },
        ),
      ),
    leader: (scope, context) =>
      withClient((client) =>
        withClientTransaction(
          client,
          { begin: "BEGIN READ ONLY", authorization: worldAuthorization(context) },
          async () => {
            const { rows } = await client.query("SELECT * FROM clockgrove.world_leader($1,$2,$3)", [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
            ]);
            return displayLeader(rows[0] as Leader | undefined);
          },
        ),
      ),
    list: async (town, context, company) => {
      const read = (retry: boolean) =>
        withClient((client) =>
          withClientTransaction(
            client,
            {
              begin: company ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN READ ONLY",
              authorization: worldAuthorization(context),
            },
            async () => {
              const { rows } = await client.query("SELECT * FROM clockgrove.player_worlds($1,$2)", [
                town.tenantId,
                town.worldId,
              ]);
              const worlds = rows.map((row) => {
                const { world_id, timeline_id, space_id, keeper, last_visit, watching } = row as {
                  world_id: string;
                  timeline_id: string;
                  space_id: string;
                  keeper: boolean;
                  last_visit: string | Date;
                  watching: boolean;
                };
                return {
                  ...namedWorld(world_id),
                  timelineId: timeline_id,
                  spaceId: space_id,
                  keeper,
                  lastVisit: new Date(last_visit).toISOString(),
                  ...(watching && { watching: true as const }),
                };
              });
              if (!company || !worlds.length) return { worlds };
              const { names, pending } = await listedCompany(
                client,
                context,
                worlds,
                (scope, deadline) => ready(scope, scope.worldId === town.worldId, deadline),
                retry,
              );
              return {
                worlds: worlds.map((world) => ({
                  ...world,
                  people: names.get(world.worldId) ?? null,
                })),
                pending,
              };
            },
          ),
        );
      const first = await read(false);
      if (!first.pending?.length) return first.worlds;
      // Like look, allow one arrival. Release the snapshot before advancing any clock.
      await Promise.allSettled(first.pending.map(({ scope, context }) => arrive(scope, context)));
      return (await read(true)).worlds;
    },
    remove: async (scope, context, personId) =>
      (await endWatch(scope, context, personId)) ||
      withClient((client) =>
        new PostgreSqlCommandOwner(client).removePlayer(scope, context, personId),
      ),
    stopWatching: (scope, context, leaveId) => endWatch(scope, context, undefined, leaveId),
    carryover: (scope, context, gameId, text, operation) =>
      withClient((client) =>
        withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
          const { rows } = await client.query(
            "SELECT clockgrove.leave_game_writing($1,$2,$3,$4,$5,$6,$7) AS written",
            [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
              scope.spaceId,
              gameId,
              text,
              operation ?? null,
            ],
          );
          return (rows[0] as { written: boolean }).written;
        }),
      ),
    start: async (town, context, key, entry, time, change) => {
      const entered = await withClient(async (client) => {
        const authorization = worldAuthorization(context);
        const { principalId } = context;
        const kept = new PostgreSqlKeptWorldStore(client, metrics);
        const source = await townPack(client, town);
        const { pack } = source;
        const birth = (
          caseId: string,
          entry: WorldEntry,
          time: WorldTime | undefined,
          store: Parameters<typeof startWorld>[1],
        ) =>
          startWorld(
            {
              authorization,
              caseId,
              keeper: {
                personId: principalId,
                guest: context.roles.some((role) => role === "world-guest"),
              },
              pack,
              from: { townWorldId: town.worldId, entry },
              ...(time !== undefined && { time }),
            },
            store,
          );
        if (!change) {
          const invitation = newInvitation();
          const capacity = visitorPolicyOf(
            pack.genesis.resources
              .filter(({ kind }) => kind === "policies")
              .map(({ bytes, path }) => decodeResource(bytes, path)),
          )?.maximumPlayers;
          let result: Awaited<ReturnType<typeof kept.startAndEnter>> | undefined;
          await birth(
            `world-start:${sha256Hex(canonicalBytes([town.worldId, principalId, key]))}`,
            entry,
            time,
            {
              start: async (input) => {
                result = await kept.startAndEnter(
                  input,
                  town,
                  invitation,
                  capacity,
                  source.needsPack,
                  entryPlay(),
                );
                return result.world;
              },
            },
          );
          if (!result) throw new Error("missing world start");
          source.needsPack = false;
          const checks = playChecks();
          if (checks) checks.created = result.created;
          if (result.follow) {
            const scope = { ...town, ...scopeOf(result.entered) } as RuntimeScope;
            if (result.policy && checks?.door?.play?.home) {
              checks.townClock = result.policy;
              // Birth stands even if the place never receives the join.
              checks.recoverClock = async () => {
                await withClient((client) =>
                  new PostgreSqlCommandOwner(client).followClock(scope, town),
                );
                await scheduleAlarm(scope, true);
              };
            } else await new PostgreSqlCommandOwner(client).followClock(scope, town);
          }
          return { ...result.entered, issued: result.invitation };
        }
        const born = await kept.change(
          authorization,
          town.worldId,
          change,
          (caseId, originalEntry, originalTime, hash, store) => {
            if (hash !== pack.genesis.artifact.contentHash)
              throw new ProvisioningCaseConflictError(town.tenantId, change.privateWorldId);
            return birth(caseId, originalEntry, originalTime, store);
          },
        );
        if ("status" in born) return born;
        const entered = await kept.enter(authorization, { worldId: born.worldId });
        if (entered === undefined || entered.as === "oversee")
          throw new Error("a started world did not let its keeper in");
        await new PostgreSqlCommandOwner(client).followClock(
          { ...town, ...scopeOf(entered) } as RuntimeScope,
          town,
        );
        return entered;
      });
      if (!("status" in entered)) await attended(town.tenantId, entered);
      return entered;
    },
    cancelEntry: (scope, context) =>
      withClient((client) =>
        withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
          await client.query("SELECT clockgrove.settle_entry($1,$2,$3,false)", [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
          ]);
        }),
      ),
    enter: async (context, way) => {
      const entered = await store((kept) =>
        kept.entryDecision(worldAuthorization(context), way, entryPlay()),
      );
      if (typeof entered === "string") return entered;
      // An owner's views of a world are no place in it: they come in as anyone does.
      return attended(context.tenantId, entered?.as === "oversee" ? undefined : entered);
    },
    read: async (context) => {
      const { worldId, timelineId, spaceId } = context;
      if (!worldId || !timelineId) return;
      if (timelineId.startsWith("branch:")) {
        if (spaceId)
          await store((kept) =>
            kept.markCopyRead(worldAuthorization(context), { worldId, timelineId, spaceId }),
          );
      } else {
        const mark = () =>
          store((kept) => kept.markPlayed(worldAuthorization(context), worldId, null));
        await (playChecks()?.played([context.tenantId, worldId, context.principalId], mark) ??
          mark());
      }
    },
    arrive,
    invite: (context, worldId, kind, invitation, scope, options) =>
      withClient(async (client) => {
        const capacity =
          invitation && kind === "play"
            ? visitorPolicyOf(
                await new PostgreSqlCommandOwner(client).installedPolicies(scope, context),
              )?.maximumPlayers
            : undefined;
        return new PostgreSqlKeptWorldStore(client).invite(
          worldAuthorization(context),
          worldId,
          kind,
          invitation,
          { ...options, ...(capacity !== undefined && { capacity }) },
        );
      }),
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
  roster: [],
  list: ["company"],
  carryover: ["gameId", "text", "operation"],
  start: ["key", "entry", "time", "operation", "privateWorldId", "confirmation"],
  remove: ["personId"],
  leave: ["leaveId"],
  enter: ["invitation", "privateWorldId"],
  invite: ["kind", "withdraw", "singleUse", "personId"],
  rule: ["worldsPerPerson", "guestLimit", "guestIdleDays", "personIdleDays"],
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
    worldName: namedWorld(entered.worldId).name,
    as: entered.as,
    entry: entered.entry,
  });
  if (action === "roster") {
    const roster = await port.roster(scope, context);
    return roster.length
      ? answer(200, { roster })
      : refuse(403, "not-playing", "Only current players can read the roster.");
  }
  if (action === "list")
    return answer(200, { worlds: await port.list(scope, context, fields.company === true) });
  const leaderRefusal = async (error: string, fallback: string) => {
    const leader = await port.leader(scope, context);
    return refuse(
      403,
      error,
      leader && !leader.self
        ? `Only ${leader.name} (${leader.id}) can invite or remove players.`
        : fallback,
    );
  };
  if (action === "remove") {
    return (await port.remove(scope, context, words(fields.personId, "personId")))
      ? answer(200, { removed: true })
      : leaderRefusal("removal-refused", "You cannot remove that player.");
  }
  if (action === "leave")
    return (await port.stopWatching(
      scope,
      context,
      fields.leaveId === undefined ? undefined : words(fields.leaveId, "leaveId"),
    ))
      ? answer(200, { left: true })
      : refuse(409, "not-watching", "Only someone who watches leaves this way.");
  if (action === "carryover") {
    const { operation } = fields;
    if (
      operation !== undefined &&
      (typeof operation !== "string" || !/^[a-f0-9]{64}$/u.test(operation))
    )
      throw new ContractDecodeError("operation", "expected a SHA-256 digest");
    const written = await port.carryover(
      scope,
      context,
      words(fields.gameId, "gameId"),
      fields.text as string,
      operation,
    );
    return written
      ? answer(200, { ok: true })
      : refuse(409, "writing-refused", "You cannot leave that writing for this game.");
  }
  if (action === "start") {
    const change: ChangeWorld | undefined =
      fields.operation === undefined
        ? undefined
        : {
            operation: choice(fields.operation, ["restart", "give-up"] as const, "operation"),
            privateWorldId: words(fields.privateWorldId, "privateWorldId"),
            ...(fields.confirmation !== undefined && {
              confirmation: words(fields.confirmation, "confirmation"),
            }),
          };
    if (!change && (fields.confirmation !== undefined || fields.privateWorldId !== undefined))
      throw new ContractDecodeError("operation", "expected restart or give-up");
    const key = change ? "" : words(fields.key, "key");
    const entry = choice(fields.entry ?? "invited", WORLD_ENTRIES, "entry");
    const time = fields.time === undefined ? undefined : choice(fields.time, WORLD_TIMES, "time");
    try {
      const entered = await port.start(scope, context, key, entry, time, change);
      if ("status" in entered) {
        if (entered.status === "refused")
          return refuse(
            409,
            "change-refused",
            "You cannot do that now. Ask again before confirming.",
          );
        if (entered.status === "confirm")
          return answer(200, {
            ...entered,
            question:
              change?.operation === "restart"
                ? "Start again? Everyone loses all progress, conversations and invitations in this world. Friends must agree and rejoin."
                : "Give up this world? Everyone loses access, all progress and conversations. The world will be deleted.",
          });
        return answer(200, entered);
      }
      if ("issued" in entered) return answer(200, { ...inside(entered), ...entered.issued });
      if (entered.entry === "one") return answer(200, inside(entered));
      const invitation = newInvitation();
      const issued = await port.invite(context, entered.worldId, "play", invitation, scope, {
        starting: true,
      });
      if (typeof issued === "string") return answer(200, inside(entered));
      return answer(200, { ...inside(entered), invitation, ...issued });
    } catch (error) {
      if (error instanceof ProvisioningCaseConflictError)
        return change
          ? refuse(409, "pack-changed", "The original pack is no longer available here.")
          : refuse(409, "key-used", "That key already started a world, and not one like this.");
      if (!(error instanceof WorldStartRefusedError)) throw error;
      if (error.code === "WORLD_LIMIT_REACHED" && error.worlds.length) {
        const worlds = error.worlds.map(namedWorld);
        return answer(409, {
          error: "world-limit-reached",
          private: true,
          worlds,
          reason:
            error.message +
            " " +
            worlds.map(({ name, worldId }) => `${name} (${worldId})`).join(", "),
        });
      }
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
    if (entered === "removed")
      return refuse(403, "player-removed", "You were removed from this world.");
    if (typeof entered === "string")
      return answer(403, { error: "not-invited", why: entered, reason: NOT_INVITED[entered] });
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
    if (fields.withdraw !== undefined && typeof fields.withdraw !== "boolean")
      throw new ContractDecodeError("withdraw", "expected a boolean");
    const invitation = fields.withdraw ? null : newInvitation();
    if (fields.singleUse !== undefined && typeof fields.singleUse !== "boolean")
      throw new ContractDecodeError("singleUse", "expected a boolean");
    if (fields.personId !== undefined && kind !== "play")
      throw new ContractDecodeError("personId", "expected a play invitation");
    const invited = await port.invite(context, scope.worldId, kind, invitation, scope, {
      singleUse: fields.singleUse === true,
      ...(fields.personId !== undefined && { personId: words(fields.personId, "personId") }),
    });
    if (invited === "world-full")
      return refuse(409, invited, "This world has no room for another player.");
    if (invited === "world-over")
      return refuse(409, invited, "This world's game has ended, and the world with it.");
    if (invited === "refused") return leaderRefusal("not-yours", "You cannot invite others here.");
    if (invited === "one")
      return refuse(409, "one-person", "This world was started for one person alone.");
    return invited === "withdrawn"
      ? answer(200, { kind, withdrawn: true })
      : answer(200, { kind, invitation, ...invited });
  }
  await port.configure(context, scope.worldId, {
    worldsPerPerson: count(fields.worldsPerPerson, "worldsPerPerson"),
    ...(fields.guestLimit !== undefined && { guestLimit: count(fields.guestLimit, "guestLimit") }),
    ...(fields.guestIdleDays !== undefined && {
      guestIdleDays: count(fields.guestIdleDays, "guestIdleDays"),
    }),
    ...(fields.personIdleDays !== undefined && {
      personIdleDays: count(fields.personIdleDays, "personIdleDays"),
    }),
  });
  return answer(200, { ok: true });
}
