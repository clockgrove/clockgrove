import type { LocalWorldReady } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { type Call, HOUR } from "./wickerfold-world.js";

export type Scope = Awaited<ReturnType<typeof guestScope>>;
export interface Player {
  readonly token: string;
  readonly personaId: string;
}
/** A private world, and the guest who started it, in it. */
export interface Mine extends Player {
  readonly scope: Scope;
  readonly invitation: string;
}

/** Private worlds started from `world`, and what their players and its owner do there. */
export function undoing(world: LocalWorldReady, call: Call) {
  const post = poster(world.origin);
  const outcome = async (tool: string, { token }: Player, args: object) =>
    (await call(tool, { token, ...args })).value.outcome;
  const act = (who: Player, kind: string, args: object = {}) =>
    outcome("shared_commons", who, { kind, ...args });
  const owner = async (route: string, body: object): Promise<any> =>
    (await post(`/v1/runtime/${route}`, body, world.owner.credential)).json();
  return {
    act,
    owner,
    undo: (who: Player) => act(who, "undo"),
    say: (who: Player, text: string) => outcome("shared_say", who, { text }),
    go: (who: Player, exit: string) => outcome("shared_go", who, { exit }),
    look: async ({ token }: Player) => (await call("shared_look", { token })).value,
    async start(entry = "invited"): Promise<Mine> {
      const { token, invitation, personaId } = (await call("start_world", { entry })).value;
      return { token, invitation, personaId, scope: await guestScope(world.origin, token) };
    },
    async hours({ scope }: Mine, hours: number) {
      for (let complete = false; !complete; )
        complete =
          (await owner("clock/advance", { ...scope, throughMs: hours * HOUR })).complete === true;
    },
  };
}
