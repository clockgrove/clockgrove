import { guestLabel } from "@clockgrove/domain";

export interface ModelPlayer {
  readonly personaId: string;
  readonly principalId: string;
  readonly worldMembershipId?: string;
  readonly playerName?: string;
}

/** Local to one inference. Never enumerate players to the model or derive a label from an id. */
export function modelPlayers(players: readonly ModelPlayer[]) {
  const labels = new Map<string, string>();
  const names = new Map<string, string>();
  const people = new Map<string, ModelPlayer>();
  const mentions = new Map<string, ModelPlayer>();
  for (const player of players) {
    const { personaId, principalId, worldMembershipId, playerName } = player;
    for (const id of [personaId, principalId, worldMembershipId]) if (id) mentions.set(id, player);
    for (const name of [playerName, guestLabel(personaId)]) {
      if (!name) continue;
      // A memory can itself contain a JSON quotation inside the prompt's JSON.
      let spelling = name;
      for (const _ of ["plain", "quoted", "embedded"]) {
        mentions.set(spelling, player);
        const escaped = JSON.stringify(spelling).slice(1, -1);
        if (escaped === spelling) break;
        spelling = escaped;
      }
    }
  }
  const alternatives = [...mentions.keys()]
    .sort((a, b) => b.length - a.length)
    .map((value) => {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return (
        (/^[\p{L}\p{N}]/u.test(value) ? "(?<![\\p{L}\\p{N}])" : "") +
        escaped +
        (/[\p{L}\p{N}]$/u.test(value) ? "(?![\\p{L}\\p{N}])" : "")
      );
    });
  const pattern = alternatives.length ? new RegExp(alternatives.join("|"), "gu") : undefined;
  function mask(text: string, located?: (from: number, to: number, label: string) => void) {
    if (!pattern) return text;
    return text.replace(pattern, (value: string, at: number) => {
      const player = mentions.get(value)!;
      const { personaId, principalId, worldMembershipId } = player;
      let label = labels.get(personaId);
      if (!label) {
        label = `Player_${crypto.randomUUID().replaceAll("-", "")}`;
        labels.set(personaId, label);
        people.set(label, player);
      }
      // Seeing an id in a belief does not mean the actor has heard a name.
      if (value !== personaId && value !== principalId && value !== worldMembershipId)
        names.set(label, player.playerName ?? guestLabel(personaId) ?? "a visitor");
      located?.(at, at + value.length, label);
      return label;
    });
  }
  const token = /Player_[a-f0-9]{32}/gu;
  function restore(text: string) {
    return text.replace(
      token,
      (label) => names.get(label) ?? (people.has(label) ? "a visitor" : label),
    );
  }
  function command(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(command);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [
          key,
          typeof field === "string" && /personaId$/iu.test(key) && people.has(field)
            ? people.get(field)!.personaId
            : command(field),
        ]),
      );
    return typeof value === "string" ? restore(value) : value;
  }
  return { mask, restore, command };
}
