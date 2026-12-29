/** A committed visitor's physical effect, whether named directly or chosen from words.
 * A carried brace is set down. Tipping a carrier makes no such drop. */
export function turnAct(
  kind: unknown,
  act: { target?: unknown; objectId?: unknown; targetId?: unknown },
  receipt: { fastening?: unknown; lightChanged?: unknown },
) {
  const { fastening } = receipt;
  if (kind === "brace" && fastening !== "tipped" && typeof act.objectId === "string")
    return { kind: "drop", target: act.objectId } as const;
  if (kind === "bar" && fastening === "barred" && typeof act.targetId === "string")
    return { kind, target: act.targetId } as const;
  if (typeof act.target !== "string") return;
  if (
    (kind === "fasten" && fastening === "fastened") ||
    (kind === "unfasten" && fastening === "open") ||
    (kind === "force" && fastening === "forced") ||
    ((kind === "light" || kind === "extinguish") && receipt.lightChanged === true)
  )
    return { kind, target: act.target } as const;
  return undefined;
}

/** A listener can match a radio override only when the handling identified the target. */
export const doorResolvers = {
  fasten: "visitor-heard-fasten@1",
  unfasten: "visitor-heard-unfasten@1",
  bar: "visitor-heard-bar@1",
  force: "visitor-heard-force@1",
  door: "visitor-heard-door@1",
} as const;

export function heardDoor(frame: import("./scene-connection.js").ScenePerception) {
  for (const kind of Object.keys(doorResolvers) as (keyof typeof doorResolvers)[]) {
    if (frame.resolverVersion !== doorResolvers[kind]) continue;
    if (frame.detailLevel === "full" && kind !== "door" && frame.targetId)
      return { doorSound: { kind, target: frame.targetId } };
    return { doorSound: { kind: "door" as const } };
  }
  return {};
}
