/** Both kept and rehydrated looks use the play surface installed on this deployment. */
export function hasMemberPlay(env: {
  readonly LOCAL_MEMBER_PLAY?: string;
  readonly PRIVATE_GAME_DO?: unknown;
  readonly PRIVATE_GAME_DEFINITION?: string;
}) {
  return Boolean(env.LOCAL_MEMBER_PLAY || (env.PRIVATE_GAME_DO && env.PRIVATE_GAME_DEFINITION));
}
