import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import type { PrivateGameRules } from "../game/subject.js";
import { characterEntityMovable, movableCharacterMessage } from "../game/subjects/characters.js";
import { parseGame } from "../game.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    game: {
      policy: "game";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly game?: PrivateGameRules;
  }
}

export const gameDeclaration: VisitorDeclaration<"game"> = {
  id: "game",
  policy: {
    game: {
      order: 130,
      read: (value, at, { policy, spaceIds, entityIds }) =>
        parseGame(
          value,
          at,
          spaceIds,
          entityIds,
          new Set(policy.standingSounds?.map((sound) => sound.id)),
          { spaces: policy.spaces, entities: policy.entities, entrySpaceId: policy.entrySpaceId },
        ),
    },
  },
  agrees: {
    order: 180,
    // A mobility binding can make a character's entity something a visitor could move.
    check({ policy, path }) {
      policy.game?.characters?.forEach((character, i) => {
        const entity = policy.entities.find((item) => item.id === character.id)!;
        const why = characterEntityMovable(entity, policy.mobility?.bindings);
        if (why)
          fail(
            "INVALID_POLICY",
            `${path}.game.characters[${i}].id`,
            movableCharacterMessage(entity, why),
          );
      });
    },
  },
};
