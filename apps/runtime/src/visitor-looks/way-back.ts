import {
  allowDecision,
  executeWorldCommand,
  installedWorldBehaviorPack,
  visitorMoveJudge,
  type WorldCommandStep,
} from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import { type CommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { visitorsOf, withDealEvidence } from "@clockgrove/kernel";
import {
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { nowDate } from "../clock.js";
import { installedSpaces, visitorPlaces } from "../visitors.js";
import { worldCommandBytes } from "../world-command-bytes.js";
import type { Look, SightedRead } from "./family.js";
import { shopTrust } from "./shop-trust.js";

interface Step {
  from: SpaceId;
  exit: string;
  reason: string | undefined;
  obstacles: number;
  distance: number;
}

/** Search only the caller's map. A guessed id cannot distinguish an unseen place from a missing one. */
export async function wayBack(read: SightedRead, backTo: string) {
  const { authorization, visitor, state, sight } = read;
  const { anchor, policy } = sight;
  const refused = {
    ok: false,
    code: "no-route",
    reason: "You don't know a way back there.",
  } as const;
  if (!anchor) return refused;
  const body = visitorsOf(state).body({ ...visitor, principalId: authorization.principalId });
  if (!body) return refused;
  const past = read.hint?.undone ?? (await read.reader.undoneVisits(authorization, visitor));
  const crossings = past.crossings.map((way) => ({
    ...way,
    kind: "moved" as const,
    personaId: visitor.personaId,
  }));
  const remembered = {
    ...body,
    places: [...past.places, ...(body.places ?? [])],
    crossings: [...body.crossings, ...past.crossings],
  };
  const observer = {
    ...sight.observer,
    senses: {
      ...sight.observer.senses,
      crossings: [...sight.observer.senses.crossings, ...crossings],
    },
  };
  const visited = new Map(
    visitorPlaces(policy, state, remembered, observer).map((place) => [place.spaceId, place]),
  );
  if (!visited.has(backTo) || !visited.has(anchor)) return refused;
  function answer(steps: Step[]) {
    const exits = steps.map((step) => step.exit);
    const text = steps
      .map(({ exit, reason }) => (reason ? `${exit} (${reason})` : exit))
      .join(" → ");
    return { ok: true as const, hint: { backTo, exits, text: text || "You are already there." } };
  }
  if (anchor === backTo) return answer([]);
  const commands = await visitorCommands(read);
  if (!commands) return refused;
  const inspect = commands;
  async function search(start: SpaceId, allowBlocked: boolean) {
    const reached = new Map<string, Step>();
    let frontier = new Map<SpaceId, WorldState>([[start, state]]);
    for (let distance = 1; frontier.size; distance++) {
      const next = new Map<SpaceId, WorldState>();
      for (const [from, projected] of frontier) {
        const room = visited.get(from);
        if (!room) continue;
        for (const { name, to } of room.exits) {
          if (!to) continue;
          const previous = reached.get(to);
          if (!visited.has(to) || to === start || (previous && previous.distance < distance))
            continue;
          if (previous && previous.obstacles === 0) continue;
          const step = await inspect(name, (request, locked, installed, pack, run) => {
            if (!run) return;
            const judge = visitorMoveJudge(request, locked, installed, pack);
            return judge(from, name, projected, {
              knownTo: decodeOpaqueId(to, "SpaceId"),
              step: run,
            });
          });
          if (!step || step.spaceId !== to || (!allowBlocked && step.reason !== undefined))
            continue;
          const obstacles = (reached.get(from)?.obstacles ?? 0) + Number(step.reason !== undefined);
          // Finish this distance before expanding it. A later path may need fewer changes.
          if (previous && previous.obstacles <= obstacles) continue;
          reached.set(to, { from, exit: name, reason: step.reason, obstacles, distance });
          next.delete(step.spaceId);
          if (step.state) next.set(step.spaceId, step.state);
        }
      }
      if (reached.has(backTo)) {
        const steps: Step[] = [];
        for (let step = reached.get(backTo); step; step = reached.get(step.from)) steps.push(step);
        return answer(steps.reverse());
      }
      frontier = next;
    }
    return undefined;
  }
  return (await search(anchor, false)) ?? (await search(anchor, true)) ?? refused;
}

type SnapshotRead = Pick<
  SightedRead,
  "client" | "authorization" | "visitor" | "context" | "scope" | "state" | "head" | "installed"
> &
  Pick<Look, "requests"> &
  Partial<Pick<SightedRead, "stored" | "resources">>;

export async function withVisitorSnapshot<T>(
  read: SnapshotRead,
  exit: string,
  inspect: (...args: Parameters<typeof visitorMoveJudge>) => T,
  previewReplies?: "own" | "everyone" | "forms",
) {
  const forms = previewReplies === "forms";
  const commands = await visitorCommands(read, forms);
  return commands?.(exit, inspect, forms ? "own" : previewReplies);
}

/** Load the pack once. Each exit gets its own command admission against the same head. */
async function visitorCommands(
  {
    client,
    authorization,
    visitor,
    context,
    scope,
    state,
    head,
    installed: map,
    requests,
    stored,
    resources: held,
  }: SnapshotRead,
  useRead = false,
) {
  if (!context.grants.some((grant) => grant === "runtime:world-command")) return;
  const reader = new PostgreSqlWorldOwnerReader(client);
  const snapshot = (useRead || requests?.world) && stored && held ? stored : undefined;
  const { partitionId, streamId, routingEpoch } =
    snapshot ?? (await reader.route(authorization, scope));
  const resources =
    requests?.world && snapshot && held
      ? held
      : await reader.installedResources(authorization, scope, ["policies", "archetypes", "spaces"]);
  if (resources.contentHash !== map.contentHash) return;
  const installed = { ...map, spaceDefinitions: installedSpaces(resources) };
  const pack = installedWorldBehaviorPack(
    resources,
    resources.resources
      .filter((r) => r.kind === "policies")
      .map((r) => decodeResource(r.content, r.path)),
  );
  const { tenantId, worldId, timelineId, spaceId } = scope;
  const { principalId, roles, grants, privacyCeiling, callerKind, authentication } = context;
  const { worldMembershipId, personaId } = visitor;
  return async function inspectCommand<T>(
    exit: string,
    inspect: (...args: [...Parameters<typeof visitorMoveJudge>, WorldCommandStep?]) => T,
    previewReplies?: "own" | "everyone",
  ) {
    const trust = previewReplies && shopTrust(map.policy, resources, personaId);
    const commandId = decodeOpaqueId(crypto.randomUUID(), "CommandId");
    const command: CommandEnvelope<string, unknown> = {
      schemaVersion: 1,
      type: "visitor.move",
      commandId,
      target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
      expected: { partitionRevision: state.revision },
      issuedAt: nowDate().toISOString(),
      context: {
        version: 1,
        correlationId: context.correlationId,
        requestId: context.requestId,
      },
      attribution: {
        principalId,
        worldMembershipId,
        personaId,
        effectiveActorId: personaId,
        causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
      },
      payload: { schemaVersion: 1, exit },
    };
    const epochs = { routingEpoch, authorityEpoch: routingEpoch };
    const request = {
      authorization,
      command,
      route: { partitionId, streamId, spaceId },
      ...(previewReplies && { previewReplies }),
      commandBytes: worldCommandBytes({ scope, command, epochs }, principalId),
      authorityDecision: allowDecision({
        ...scope,
        commandId,
        attribution: command.attribution,
        inputs: {
          principalId,
          roles,
          grants,
          privacyCeiling,
          worldMembershipId,
          personaId,
          callerKind,
          authentication,
        },
      }),
      events: [],
      dispatches: [],
      stableResult: null,
      projectionDelta: null,
    };
    if (snapshot && previewReplies === "own") {
      const behavior =
        trust && snapshot.deals
          ? {
              ...pack,
              policy: withDealEvidence(pack.policy, { ...snapshot.deals, ...trust.rules }),
            }
          : pack;
      return inspect(request, snapshot, installed, behavior);
    }
    // Only a command can judge the other bearers' membership and the party's passage to
    // another place. Abort before append, including when the journal declines admission.
    const rollback = new Error("directions");
    let judge: T | undefined;
    try {
      await withAtomicWorldCommands(client, authorization, async (scoped) => {
        const journal = new PostgreSqlWorldCommandJournal(scoped, undefined, {}, undefined, epochs);
        const observe =
          (run?: WorldCommandStep): WorldCommandStep =>
          (locked) => {
            if (
              locked.coveredHeadSequence === head &&
              locked.packContentHash === installed.contentHash
            ) {
              const behavior =
                trust && locked.deals
                  ? {
                      ...pack,
                      policy: withDealEvidence(pack.policy, {
                        ...locked.deals,
                        ...trust.rules,
                      }),
                    }
                  : pack;
              judge = inspect(request, locked, installed, behavior, run);
            }
            throw rollback;
          };
        if (previewReplies) {
          await journal.executeWorldCommand(
            request,
            observe(),
            trust ? { actorIds: [], deals: trust.request } : undefined,
            undefined,
            undefined,
            installed.policy,
          );
        } else {
          await executeWorldCommand(request, {
            visitors: installed,
            behavior: { behaviorFor: async () => pack },
            journal: {
              executeWorldCommand: (asked, run, ...options) =>
                journal.executeWorldCommand(asked, observe(run), ...options),
            },
          });
        }
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    return judge;
  };
}
