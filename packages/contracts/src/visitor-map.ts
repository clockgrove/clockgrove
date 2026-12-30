import { decodeObservationRequest, type ObservationRequest } from "./browser-protocol.js";
import { decodeOpaqueId, type SpaceId } from "./ids.js";
import { array, ContractDecodeError, exactKeys, record, string } from "./validation.js";

export interface VisitorMapView extends ObservationRequest {
  readonly places: readonly {
    readonly spaceId: SpaceId;
    readonly name: string;
    readonly fromBefore?: true;
    readonly light: "dark" | "illuminated" | "ambient";
    readonly exits: readonly {
      readonly name: string;
      readonly taken: boolean;
      readonly to?: SpaceId;
    }[];
  }[];
}

/** The places a visitor has been, as their map and a recap give them. */
export function decodeVisitorPlaces(entries: unknown, at: string): VisitorMapView["places"] {
  const entered = new Set<SpaceId>();
  const places = array(entries, at, (entry, path): VisitorMapView["places"][number] => {
    const place = record(entry, path);
    exactKeys(place, ["spaceId", "name", "light", "exits"], ["fromBefore"], path);
    if ("fromBefore" in place && place.fromBefore !== true)
      throw new ContractDecodeError(`${path}.fromBefore`, "expected true");
    const { light } = place;
    if (light !== "dark" && light !== "illuminated" && light !== "ambient")
      throw new ContractDecodeError(`${path}.light`, "unknown light");
    const spaceId = decodeOpaqueId(place.spaceId, "SpaceId");
    if (entered.has(spaceId)) throw new ContractDecodeError(path, "duplicate place");
    entered.add(spaceId);
    const names = new Set<string>();
    const exits = array(place.exits, `${path}.exits`, (item, exitPath) => {
      const exit = record(item, exitPath);
      exactKeys(exit, ["name", "taken"], ["to"], exitPath);
      const name = string(exit.name, `${exitPath}.name`);
      if (names.has(name)) throw new ContractDecodeError(exitPath, "duplicate exit");
      names.add(name);
      if (typeof exit.taken !== "boolean")
        throw new ContractDecodeError(`${exitPath}.taken`, "expected a boolean");
      return {
        name,
        taken: exit.taken,
        ...("to" in exit ? { to: decodeOpaqueId(exit.to, "SpaceId") } : {}),
      };
    });
    return {
      spaceId,
      light,
      ...(place.fromBefore === true && { fromBefore: true as const }),
      name: string(place.name, `${path}.name`),
      exits,
    };
  });
  for (const place of places)
    for (const exit of place.exits)
      if (exit.to !== undefined && !entered.has(exit.to))
        throw new ContractDecodeError(at, "exit links to an unentered place");
  return places;
}

export function decodeVisitorMap(value: unknown): VisitorMapView {
  const { places, ...request } = record(value, "visitorMap");
  const scope = decodeObservationRequest(request);
  return { ...scope, places: decodeVisitorPlaces(places, "visitorMap.places") };
}
