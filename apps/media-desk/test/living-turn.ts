import { decodePrivateGameAnswer } from "@clockgrove/client";
import { living } from "../../../packages/application/test/living-lighthouse.js";
import {
  burningSpaces,
  heardStandingSounds,
  remembersVisitorExit,
  sensesOf,
  visitorInView,
  visitorItem,
  visitorsOf,
} from "../../../packages/kernel/src/index.js";
import { hummingCaveSource } from "../../../packages/simulator/test/fixtures/humming-cave.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
import { readVisitorTurn } from "../../runtime/src/visitor-turn.js";

type Act =
  | { kind: "pickup" | "drop"; objectId: string }
  | { kind: "put"; objectId: string; containerId: string }
  | { kind: "light" | "extinguish"; target: string }
  | { kind: "move"; exit: string }
  | { kind: "trade-accept"; tradeId: string }
  | { kind: "touch" | "listen" };

function command(action: Act): [string, object] {
  switch (action.kind) {
    case "trade-accept":
      return ["visitor.commons", { action }];
    case "move":
      return ["visitor.move", { exit: action.exit }];
    case "put":
      return ["visitor.mobility", { action: { ...action, kind: "placeInContainer" } }];
    case "pickup":
    case "drop":
      return ["visitor.mobility", { action }];
    default:
      return ["visitor.sense", { action }];
  }
}

/** A repeated light is a committed command, but only a change makes a sound. */
function effect(action: Act, events: readonly string[]) {
  switch (action.kind) {
    case "move":
      return { kind: action.kind, target: action.exit };
    case "pickup":
    case "put":
      return { kind: action.kind, target: action.objectId };
    case "light":
    case "extinguish":
      return events.includes("visitor.sense") ? action : undefined;
    default:
      return undefined;
  }
}

type Play = (action?: Act) => Promise<ReturnType<typeof decodePrivateGameAnswer>>;
export async function cave(hum = false): Promise<Play> {
  const source = await editVisitorPolicy(await hummingCaveSource(), (policy) => ({
    ...policy,
    // These audio walks replace the cave sound, so keep only the shelf point.
    games: policy.games!.map((game) => ({
      ...game,
      score: { ...game.score!, points: game.score!.points.filter((point) => point.id === "home") },
    })),
    standingSounds: hum
      ? [
          {
            id: "private-source",
            spaceId: "cave.seep",
            description: "A low hum",
            radius: 2,
            stopped: "Quiet.",
            returned: "Again.",
            fromByExit: { mouth: "from the north.", seep: "from below." },
          },
        ]
      : [],
  }));
  return (await worldOf(source)).join("ada");
}

export async function worldOf(
  source: Awaited<ReturnType<typeof hummingCaveSource>>,
  trading = false,
) {
  const world = await living(source, [], {}, undefined, undefined, trading, true);
  const { policy } = world;
  const join = async (who: "ada" | "bo"): Promise<Play> => {
    const joined = await world.join(who);
    if (joined.refusal) throw new Error(joined.refusal.reason);
    let turn = 0;
    let moves = 0;
    return async (action?: Act) => {
      const result = action && (await world.act(who, ...command(action)));
      if (result?.refusal) throw new Error(JSON.stringify({ action, refusal: result.refusal }));
      if (action) turn++;
      if (action?.kind === "move") moves++;
      const state = world.state();
      const body = world.body(who)!;
      const anchor = body.spaceId!;
      const senses = sensesOf(visitorsOf(state), body);
      const observer = { personaId: body.personaId, senses };
      const possessions = state.entities.flatMap(({ objectId, heldBy }) =>
        heldBy ? [{ objectId, holder: heldBy }] : [],
      );
      const read = await readVisitorTurn({
        authorization: { principalId: body.principalId },
        person: (person: unknown) => person,
        visitor: { ...body, worldId: state.worldId },
        state,
        sight: { policy, anchor, observer, possessions },
      } as never);
      if (!read.ok) throw new Error(read.reason);
      const answer = decodePrivateGameAnswer(read.answer);
      if (!answer.look.ok) throw new Error("No view");
      const look = answer.look;
      // A turn strip also carries remembered ways in the dark and what is inside open containers.
      const room = policy.spaces.find(({ id }) => id === anchor)!;
      const dark = answer.light === "dark";
      const exits = dark
        ? room.exits
            .filter((exit) => exit.lit || remembersVisitorExit(policy, observer, room, exit))
            .map(({ name }) => ({ name }))
        : look.exits.map(({ name }) => ({ name }));
      const visible = visitorInView(policy, { state, possessions }, observer, anchor)!;
      const inside = dark
        ? []
        : policy.entities.flatMap((item) => {
            const parent = visible.get(item.id)?.entity.containment?.containerId;
            const container = parent && look.entities.find(({ id }) => id === parent);
            const entry = container && visitorItem(policy, observer, item, true);
            return entry && container
              ? [{ ...entry, container: { id: container.id, name: container.name } }]
              : [];
          });
      const heard = heardStandingSounds(
        policy,
        anchor,
        new Set(burningSpaces(state, senses)),
        state,
      );
      const performed = action && result && effect(action, result.types);
      const won = state.games?.ended.some((game) =>
        game.players.some(
          (player) => player.personaId === body.personaId && player.result === "win",
        ),
      );
      return decodePrivateGameAnswer({
        ...answer,
        ...(won && { outcome: "won" }),
        turn,
        moves,
        heard,
        look: { ...look, exits, entities: [...look.entities, ...inside] },
        ...(performed && { performed }),
        ...(result && "found" in result && { found: result.found }),
      });
    };
  };
  return { world, join };
}
