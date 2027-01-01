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
): Promise<Map> {
  if (!place || !map.games?.some((game) => game.endings.some((e) => e.carryover?.space === place)))
    return map;
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query("SELECT words FROM clockgrove.read_game_writings($1,$2,$3,$4,$5) AS words", [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        place,
      ]),
  );
  if (!rows.length) return map;
  const lines = rows.map((row) => `Written here: “${(row as { words: string }).words}”`);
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
) {
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query("SELECT id FROM clockgrove.game_writing_offers($1,$2,$3,$4) AS id", [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
      ]),
  );
  return rows.map((row) => ({ kind: "game-writing", gameId: (row as { id: string }).id }));
}
