import type { VisitorDeclaration } from "../declaration.js";
import { fail, readEach, readTogether } from "../errors.js";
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
  const names = Object.keys(value).sort(compareText);
  return Object.fromEntries(
    readEach(names, (_, i) => {
      const name = names[i]!;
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
  return readEach(list(value, path), (item, i) =>
    readTogether<StandingSound>((attempt, report) => {
      const at = `${path}[${i}]`;
      const sound = exact(
        item,
        ["id", "radius", "description", "stopped", "returned"],
        ["spaceId", "entityId", "silentWhenBurningIn", "silentWhenLit", "fromByExit"],
        at,
        "INVALID_POLICY",
        report,
      );
      const words = (key: string) =>
        attempt(() => text(sound[key], `${at}.${key}`, "INVALID_POLICY"));
      const optional = <T>(key: string, read: (value: unknown, at: string) => T) =>
        Object.hasOwn(sound, key) ? attempt(() => read(sound[key], `${at}.${key}`)) : undefined;
      const mobile = Object.hasOwn(sound, "entityId");
      const key = mobile ? "entityId" : "spaceId";
      let source: string | undefined;
      if (mobile === Object.hasOwn(sound, "spaceId"))
        report("INVALID_POLICY", at, "expected exactly one of spaceId and entityId");
      else source = words(key);
      if (source !== undefined && !(mobile ? entities : rooms).has(source))
        report("INVALID_POLICY", `${at}.${key}`, "expected a listed sound source");
      const id = attempt(() => unique(sound.id, `${at}.id`, ids));
      const radius = attempt(() =>
        nonNegativeInteger(sound.radius, `${at}.radius`, "INVALID_POLICY"),
      );
      const silentWhenBurningIn = optional("silentWhenBurningIn", (value, at) =>
        roomList(value, at, rooms),
      );
      const silentWhenLit = optional("silentWhenLit", flag);
      const fromByExit = optional("fromByExit", (value, at) => directions(value, at, exits));
      return {
        id,
        ...(source !== undefined && { [key]: source }),
        radius,
        ...(silentWhenBurningIn && { silentWhenBurningIn }),
        ...(silentWhenLit !== undefined && { silentWhenLit }),
        ...(fromByExit && { fromByExit }),
        description: words("description"),
        stopped: words("stopped"),
        returned: words("returned"),
      };
    }),
  );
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
