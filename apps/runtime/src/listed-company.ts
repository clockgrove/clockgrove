import { AuthorizationRefusedError, visitorView } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { lookAsVisitor, visitorRoomSight } from "@clockgrove/kernel";
import {
  listedPage,
  listedPlaces,
  listedRecognition,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";
import { speakers } from "./visitor-looks/families/speech.js";
import { peopleHere, recognisedLook, rememberedVisit } from "./visitor-looks/people.js";
import { installedVisitors } from "./visitors.js";
import { publicVisitor, sightOf, watcherPlace, worldAuthorization } from "./world-commands.js";

/** Project just the two name lists of a look, without advancing any world's feed. */
export async function listedCompany(
  client: PostgreSqlClient,
  caller: TrustedExecutionContext,
  worlds: Parameters<typeof listedPlaces>[2],
  ready: (scope: RuntimeScope, deadline?: bigint) => Promise<boolean>,
  retry: boolean,
) {
  const authorization = worldAuthorization(caller);
  const reader = new PostgreSqlWorldOwnerReader(client);
  const places = await listedPlaces(client, authorization, worlds);
  const readiness = await Promise.allSettled(
    places.map((place) => ready(place.scope, place.deadline)),
  );
  const pending: { scope: RuntimeScope; context: TrustedExecutionContext }[] = [];
  const visible = places.flatMap((place, index) => {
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
    const status = readiness[index];
    if (status?.status !== "fulfilled") return [];
    if (!status.value) {
      if (!retry) pending.push({ scope: address, context });
      return [];
    }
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
      const cached = dark && place.visit ? rememberedVisit(look, place.visit) : undefined;
      return [
        {
          place,
          look,
          context,
          dark,
          cached,
          reading: !!dark && cached?.start.sequence !== look.head,
        },
      ];
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) return [];
      throw error;
    }
  });
  const names = new Map<string, string[]>();
  if (pending.length) return { names, pending };
  const active = visible.filter((entry) => entry.reading);
  const history = await listedRecognition(
    client,
    authorization,
    active.map(({ place, cached }) => ({ place, cached: cached?.start.sequence })),
  );
  const pages = recognitionPages(client, authorization, active.length);
  await Promise.all(
    visible.map(async ({ place, look, context, dark, cached, reading }) => {
      const { worldId } = place.scope;
      try {
        const evidence = reading ? await history.get(worldId)?.() : undefined;
        if (reading && !evidence) return;
        const shown = dark
          ? await recognisedLook(
              look,
              { reader, context, stored: place.stored },
              {
                cached,
                visit: place.visit,
                muted: place.muted,
                ...(evidence && {
                  replay: {
                    ...evidence,
                    page: (from: bigint) => pages.read(place, from),
                  },
                }),
              },
            )
          : look;
        const people = await peopleHere(shown, false, place.present);
        const { residents = [] } = await speakers(shown);
        names.set(worldId, [
          ...people.map((id) => shown.person(id).name),
          ...residents.map((person) => person.name),
        ]);
      } catch {
        // Company is optional. A failed reconstruction must not hide rejoin IDs.
      } finally {
        if (reading) pages.finish();
      }
    }),
  );
  return { names, pending };
}

// Each active fold either requests its next page or leaves. Wait for that
// boundary so different replay speeds never turn into one query per world.
function recognitionPages(
  client: PostgreSqlClient,
  authorization: ReturnType<typeof worldAuthorization>,
  active: number,
) {
  type Request = Parameters<typeof listedPage>[2][number];
  const waiting: (Request & {
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  })[] = [];
  function flush() {
    if (!active || waiting.length !== active) return;
    const batch = waiting.splice(0);
    void listedPage(client, authorization, batch).then(
      (rows) => {
        for (const item of batch) item.resolve(rows.get(item.place.scope.worldId));
      },
      (error) => {
        for (const item of batch) item.reject(error);
      },
    );
  }
  return {
    async read(place: Request["place"], from: bigint) {
      const events = await new Promise<unknown>((resolve, reject) => {
        waiting.push({ place, from, resolve, reject });
        flush();
      });
      return place.page(events, from);
    },
    finish() {
      active--;
      flush();
    },
  };
}
