import { sentenceName } from "@clockgrove/contracts";

export function listeningText(
  sounds: readonly string[],
  found: readonly { name: string; article?: string }[],
) {
  const heard = [
    ...sounds.map((sound) => (/[.!?…]$/u.test(sound.trimEnd()) ? sound : `${sound.trimEnd()}.`)),
    ...found.map((thing) => `You find ${sentenceName(thing)}.`),
  ];
  return heard.length ? `You listen. ${heard.join(" ")}` : "You listen but hear nothing.";
}
