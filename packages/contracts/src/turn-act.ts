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
