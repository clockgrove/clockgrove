/** Both kept and rehydrated looks use the play surface installed on this deployment. */
export function hasMemberPlay(env: {
  readonly LOCAL_MEMBER_PLAY?: string;
  readonly GUEST_DO?: unknown;
  readonly GUEST_DEFINITION?: string;
}) {
  return Boolean(env.LOCAL_MEMBER_PLAY || (env.GUEST_DO && env.GUEST_DEFINITION));
}
