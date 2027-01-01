import { AuthorizationRefusedError, visitorView } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { lookAsVisitor, visitorRoomSight } from "@clockgrove/kernel";
import {
  listedPlaces,
  listedRecognition,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { speakers } from "./visitor-looks/families/speech.js";
import { peopleHere, recognisedLook } from "./visitor-looks/people.js";
import { installedVisitors } from "./visitors.js";
import { publicVisitor, sightOf, watcherPlace, worldAuthorization } from "./world-commands.js";

/** Project just the two name lists of a look, without advancing any world's feed. */
export async function listedCompany(
  client: PostgreSqlClient,
  caller: TrustedExecutionContext,
  worlds: Parameters<typeof listedPlaces>[2],
) {
  const authorization = worldAuthorization(caller);
  const reader = new PostgreSqlWorldOwnerReader(client);
  const places = await listedPlaces(client, authorization, worlds);
  const visible = places.flatMap((place) => {
    const {
      scope,
      stored,
      principalId,
      personaId,
      worldMembershipId,
      privacyCeiling,
      brought,
      installed: resources,
      facts,
    } = place;
    const { watching = false, ...address } = scope;
    const context = {
      ...caller,
      ...address,
      principalId,
      personaId,
      worldMembershipId,
      privacyCeiling,
      roles: watching ? [decodeOpaqueId("world-watcher", "RoleId")] : [],
      grants: [
        decodeOpaqueId(watching ? "runtime:world-observe" : "runtime:world-command", "GrantRef"),
      ],
    };
    const installed = installedVisitors(resources, facts);
    const visitor = {
      ...address,
      partitionId: stored.partitionId,
      personaId,
      worldMembershipId,
      watching,
      ...(watching && { watchesFrom: watcherPlace(installed.policy) }),
    };
    const self = { ...visitor, principalId };
    const state = stored.document.state;
    try {
      const sight = sightOf(installed, state, visitorView(state, self, brought), self, brought);
      const view = lookAsVisitor(
        sight.policy,
        sight.anchor,
        state,
        sight.possessions,
        sight.observer,
      );
      if (!view.ok) return [];
      const look = {
        client,
        authorization: worldAuthorization(context),
        visitor,
        head: stored.coveredHeadSequence,
        state,
        resources,
        sight,
        view,
        watching,
        clockPolicy: stored.clockPolicy,
        person: (id: string) => publicVisitor(state, id),
      };
      const dark =
        !watching &&
        place.visit &&
        sight.beside.length > 0 &&
        !visitorRoomSight(sight.policy, view.spaceId, state, sight.observer.senses).visible;
      return [{ place, look, context, dark }];
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) return [];
      throw error;
    }
  });
  const dark = visible.flatMap((entry) => (entry.dark ? [entry.place] : []));
  const history = dark.length ? await listedRecognition(client, authorization, dark) : undefined;
  const names = new Map<string, string[]>();
  for (const { place, look, context, dark } of visible) {
    const { worldId } = place.scope;
    const evidence = history?.get(worldId);
    if (dark && !evidence?.replay) continue;
    const shown = evidence?.replay
      ? await recognisedLook(
          look,
          { reader, context, stored: place.stored },
          { ...evidence, replay: evidence.replay, visit: place.visit, muted: place.muted },
        )
      : look;
    const people = await peopleHere(shown, false, place.present);
    const { residents = [] } = await speakers(shown);
    names.set(worldId, [
      ...people.map((id) => shown.person(id).name),
      ...residents.map((person) => person.name),
    ]);
  }
  return names;
}
