import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import type { VisitorMap } from "@clockgrove/kernel";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";

/** Decorate only this look's map, before the ordinary darkness and sight rules. The shared
 * pack never holds a world's writings. Reading the ordered birth references also works on replay. */
export async function withGameWritings<Map extends VisitorMap>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  map: Map,
  place: string | null,
  snapshot?: { readonly room: string | null; readonly words: readonly string[] },
): Promise<Map> {
  if (!place || !map.games?.some((game) => game.endings.some((e) => e.carryover?.space === place)))
    return map;
  const words =
    snapshot?.room === place
      ? snapshot.words
      : (
          await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
            client.query(
              "SELECT words FROM clockgrove.read_game_writings($1,$2,$3,$4,$5) AS words",
              [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, place],
            ),
          )
        ).rows.map((row) => (row as { words: string }).words);
  if (!words.length) return map;
  const lines = words.map((line) => `Written here: “${line}”`);
  return {
    ...map,
    spaces: map.spaces.map((space) =>
      space.id === place
        ? { ...space, description: [space.description, ...lines].join("\n") }
        : space,
    ),
  };
}

export async function writingOffers(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  snapshot?: readonly string[],
) {
  const ids =
    snapshot ??
    (
      await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
        client.query("SELECT id FROM clockgrove.game_writing_offers($1,$2,$3,$4) AS id", [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
        ]),
      )
    ).rows.map((row) => (row as { id: string }).id);
  return ids.map((gameId) => ({ kind: "game-writing", gameId }));
}
