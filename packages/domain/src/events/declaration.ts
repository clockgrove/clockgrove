/** Where an event names an object playing a role: a path into its payload, or its attribution's actor. */
export type WorldEventRolePath =
  | readonly ["payload", ...string[]]
  | readonly ["attribution", "effectiveActorId"];

/**
 * What a world event type declares about itself beyond its version. `actor` performed the event and
 * `target` is what it was done to; either is null when the type names none. `integration` marks
 * integration bookkeeping, which advances a continuous quantity by however many steps the run took
 * (a live and a fast-forwarded run journal different numbers of it); its `quantities` are the payload
 * counts that, when any is non-zero, make one such event a material change all the same.
 */
export interface WorldEventDeclaration {
  readonly type: string;
  /** The type's current version, the only one the reducers accept. */
  readonly version: number;
  readonly actor: WorldEventRolePath | null;
  readonly target: WorldEventRolePath | null;
  readonly integration: Readonly<{ quantities: readonly string[] }> | null;
}

/** The performer named only by the event's attribution (the command's effective actor). */
export const BY_ATTRIBUTION = ["attribution", "effectiveActorId"] as const;

export function declare(
  version: number,
  actor: WorldEventRolePath | null,
  target: WorldEventRolePath | null,
  integration: WorldEventDeclaration["integration"],
): Omit<WorldEventDeclaration, "type"> {
  return { version, actor, target, integration };
}
