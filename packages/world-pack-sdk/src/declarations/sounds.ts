import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { flag, list, roomList, unique } from "../validation/policy-fields.js";
import { compareText, exact, isRecord, nonNegativeInteger, text } from "../validation/shape.js";
import type { VisitorPolicy } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    sounds: {
      policy: "standingSounds";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly standingSounds?: readonly StandingSound[];
  }
}

export interface StandingSound {
  readonly id: string;
  readonly spaceId?: string;
  readonly entityId?: string;
  readonly silentWhenLit?: boolean;
  readonly fromByExit?: Readonly<Record<string, string>>;
  readonly radius: number;
  readonly silentWhenBurningIn?: readonly string[];
  readonly description: string;
  readonly stopped: string;
  readonly returned: string;
}

function directions(value: unknown, path: string, exits: ReadonlySet<string>) {
  if (!isRecord(value)) fail("INVALID_POLICY", path, "expected exit names and phrases");
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareText)
      .map((name) => {
        const at = `${path}.${name}`;
        if (!exits.has(name)) fail("INVALID_POLICY", at, "expected a listed exit name");
        return [name, text(value[name], at, "INVALID_POLICY")];
      }),
  );
}

function sounds(
  value: unknown,
  path: string,
  rooms: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  spaces: VisitorPolicy["spaces"],
): StandingSound[] {
  const exits = new Set(spaces.flatMap((space) => space.exits.map((exit) => exit.name)));
  const ids = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const sound = exact(
      item,
      ["id", "radius", "description", "stopped", "returned"],
      ["spaceId", "entityId", "silentWhenBurningIn", "silentWhenLit", "fromByExit"],
      at,
      "INVALID_POLICY",
    );
    const mobile = Object.hasOwn(sound, "entityId");
    if (mobile === Object.hasOwn(sound, "spaceId"))
      fail("INVALID_POLICY", at, "expected exactly one of spaceId and entityId");
    const key = mobile ? "entityId" : "spaceId";
    const source = text(sound[key], `${at}.${key}`, "INVALID_POLICY");
    if (!(mobile ? entities : rooms).has(source))
      fail("INVALID_POLICY", `${at}.${key}`, "expected a listed sound source");
    return {
      id: unique(sound.id, `${at}.id`, ids),
      ...(mobile ? { entityId: source } : { spaceId: source }),
      radius: nonNegativeInteger(sound.radius, `${at}.radius`, "INVALID_POLICY"),
      ...(Object.hasOwn(sound, "silentWhenBurningIn")
        ? {
            silentWhenBurningIn: roomList(
              sound.silentWhenBurningIn,
              `${at}.silentWhenBurningIn`,
              rooms,
            ),
          }
        : {}),
      ...(Object.hasOwn(sound, "silentWhenLit")
        ? { silentWhenLit: flag(sound.silentWhenLit, `${at}.silentWhenLit`) }
        : {}),
      ...(Object.hasOwn(sound, "fromByExit")
        ? { fromByExit: directions(sound.fromByExit, `${at}.fromByExit`, exits) }
        : {}),
      description: text(sound.description, `${at}.description`, "INVALID_POLICY"),
      stopped: text(sound.stopped, `${at}.stopped`, "INVALID_POLICY"),
      returned: text(sound.returned, `${at}.returned`, "INVALID_POLICY"),
    };
  });
}

export const soundsDeclaration: VisitorDeclaration<"sounds"> = {
  id: "sounds",
  policy: {
    standingSounds: {
      order: 40,
      read: (value, at, { policy, spaceIds, entityIds }) =>
        sounds(value, at, spaceIds, entityIds, policy.spaces),
    },
  },
};
