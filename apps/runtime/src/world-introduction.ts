import type { GameDeclaration } from "@clockgrove/domain";

export interface PublicPolicy {
  readonly games?: readonly Pick<GameDeclaration, "name" | "about" | "start">[];
  readonly opening?: string;
  readonly title?: string;
  readonly description?: string;
}

// A side game in a collection does not speak for the whole world.
export function worldIntroduction({ games = [], opening, title, description }: PublicPolicy) {
  const game =
    games.find(({ start }) => start.on === "world") ?? (games.length === 1 ? games[0] : undefined);
  return {
    title: title ?? game?.name,
    description: description ?? game?.about ?? opening,
    about: game?.about,
  };
}
