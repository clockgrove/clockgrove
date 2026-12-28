import {
  allowDecision,
  installedWorldBehaviorPack,
  visitorMoveJudge,
} from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import { type CommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { visitorsOf } from "@clockgrove/kernel";
import {
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { nowDate } from "../clock.js";
import { installedSpaces, visitorPlaces } from "../visitors.js";
import { worldCommandBytes } from "../world-command-bytes.js";
import type { SightedRead } from "./family.js";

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
  const past = await read.reader.undoneVisits(authorization, visitor);
  const remembered = { ...body, places: [...past, ...(body.places ?? [])] };
  const visited = new Map(
    visitorPlaces(policy, state, remembered, sight.observer).map((place) => [place.spaceId, place]),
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
  const first = visited.get(anchor)?.exits.find(({ to }) => to !== undefined);
  if (!first) return refused;
  const decide = await withVisitorSnapshot(read, first.name, visitorMoveJudge);
  if (!decide) return refused;
  const judge = decide;
  function search(start: SpaceId, allowBlocked: boolean) {
    const reached = new Map<string, Step>();
    let frontier = new Map<SpaceId, WorldState | undefined>([[start, state]]);
    for (let distance = 1; frontier.size; distance++) {
      const next = new Map<SpaceId, WorldState | undefined>();
      for (const [from, projected] of frontier) {
        const room = visited.get(from);
        if (!room) continue;
        for (const { name, to } of room.exits) {
          if (!to) continue;
          const previous = reached.get(to);
          if (!visited.has(to) || to === start || (previous && previous.distance < distance))
            continue;
          if (previous && previous.obstacles === 0) continue;
          const step = judge(from, name, projected, decodeOpaqueId(to, "SpaceId"));
          if (!step || step.spaceId !== to || (!allowBlocked && step.reason !== undefined))
            continue;
          const obstacles = (reached.get(from)?.obstacles ?? 0) + Number(step.reason !== undefined);
          // Finish this distance before expanding it. A later path may need fewer changes.
          if (previous && previous.obstacles <= obstacles) continue;
          reached.set(to, { from, exit: name, reason: step.reason, obstacles, distance });
          next.delete(step.spaceId);
          next.set(step.spaceId, step.state);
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
  return search(anchor, false) ?? search(anchor, true) ?? refused;
}

/** Share one committed command snapshot across the choices of a single read. */
export async function withVisitorSnapshot<T>(
  {
    client,
    authorization,
    visitor,
    context,
    scope,
    state,
    head,
    installed: map,
  }: Pick<
    SightedRead,
    "client" | "authorization" | "visitor" | "context" | "scope" | "state" | "head" | "installed"
  >,
  exit: string,
  inspect: (...args: Parameters<typeof visitorMoveJudge>) => T,
  previewReplies = false,
) {
  if (!context.grants.some((grant) => grant === "runtime:world-command")) return;
  const reader = new PostgreSqlWorldOwnerReader(client);
  const { partitionId, streamId, routingEpoch } = await reader.route(authorization, scope);
  const resources = await reader.installedResources(authorization, scope, [
    "policies",
    "archetypes",
    "spaces",
  ]);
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
    ...(previewReplies && { previewReplies: true as const }),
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
  // Only a command can judge the other bearers' membership and the party's passage to
  // another place. Abort before append, including when the journal declines admission.
  const rollback = new Error("directions");
  let judge: T | undefined;
  try {
    await withAtomicWorldCommands(client, authorization, async (scoped) => {
      const journal = new PostgreSqlWorldCommandJournal(scoped, undefined, {}, undefined, epochs);
      await journal.executeWorldCommand(
        request,
        (locked) => {
          if (
            locked.coveredHeadSequence === head &&
            locked.packContentHash === installed.contentHash
          )
            judge = inspect(request, locked, installed, pack);
          throw rollback;
        },
        undefined,
        undefined,
        undefined,
        installed.policy,
      );
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return judge;
}
