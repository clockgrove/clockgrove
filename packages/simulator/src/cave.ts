export type CavePlace = "hut" | "mouth" | "seep" | "stairs" | "ledge" | "gallery";

const exits: Record<CavePlace, readonly CavePlace[]> = {
  hut: ["mouth"],
  mouth: ["hut", "seep"],
  seep: ["mouth", "stairs"],
  stairs: ["seep", "ledge"],
  ledge: ["stairs", "gallery"],
  gallery: ["ledge"],
};

const capacity = 6;

/** Complete physical position, including the time until the next drop of oil. */
export interface CaveState {
  readonly place: CavePlace;
  readonly lantern: "hut" | "carried" | "ledge";
  readonly stone: "gallery" | "carried" | "ledge";
  readonly lit: boolean;
  readonly oil: number;
  readonly basin: number;
  readonly seepPhase: 0 | 1;
  readonly exposure: 0 | 1 | 2;
  readonly won: boolean;
}

export type CaveAction =
  | `go ${CavePlace}`
  | "take lantern"
  | "take stone"
  | "light"
  | "extinguish"
  | "refill"
  | "wait";

export type CaveEvent =
  | { readonly kind: "turn"; readonly action: CaveAction }
  | { readonly kind: "seep"; readonly amount: 1 }
  | { readonly kind: "warning"; readonly message: string }
  | { readonly kind: "death" }
  | { readonly kind: "win" };

export interface CaveTurn {
  readonly state: CaveState;
  readonly events: readonly CaveEvent[];
}

/** Start at home with a full, unlit lantern and a dry basin. */
export function initialCaveState(): CaveState {
  return {
    place: "hut",
    lantern: "hut",
    stone: "gallery",
    lit: false,
    oil: capacity,
    basin: 0,
    seepPhase: 0,
    exposure: 0,
    won: false,
  };
}

/** Available visitor commands, including exits even in darkness. */
export function caveActions(state: CaveState): readonly CaveAction[] {
  if (state.won) return [];
  const actions: CaveAction[] = ["wait"];
  for (const place of exits[state.place]) actions.push(`go ${place}`);
  if (state.lantern === state.place) actions.push("take lantern");
  if (state.stone === state.place && state.lit) actions.push("take stone");
  if (state.lantern === "carried") {
    if (state.lit) actions.push("extinguish");
    else if (state.oil > 0) actions.push("light");
    if (state.place === "seep" && state.basin > 0 && state.oil < capacity) {
      actions.push("refill");
    }
  }
  return actions;
}

/** Preview one whole turn. An unavailable command spends no time. */
export function caveTurn(state: CaveState, action: CaveAction): CaveTurn | undefined {
  if (!caveActions(state).includes(action)) return undefined;
  const next = { ...state };
  const events: CaveEvent[] = [{ kind: "turn", action }];
  next.place = exits[state.place].find((place) => action === `go ${place}`) ?? state.place;
  if (action === "take lantern") next.lantern = "carried";
  if (action === "take stone") next.stone = "carried";
  if (action === "light") next.lit = true;
  if (action === "extinguish") next.lit = false;
  if (action === "refill") {
    const amount = Math.min(capacity - next.oil, next.basin);
    next.oil += amount;
    next.basin -= amount;
  }
  if (next.lit) {
    next.oil--;
    next.lit = next.oil > 0;
  }
  next.seepPhase = state.seepPhase === 0 ? 1 : 0;
  if (next.seepPhase === 0 && next.basin < capacity) {
    next.basin++;
    events.push({ kind: "seep", amount: 1 });
  }

  if (next.place !== "gallery") {
    next.exposure = 0;
  } else if (state.exposure === 2) {
    if (next.lantern === "carried") next.lantern = "ledge";
    if (next.stone === "carried") next.stone = "ledge";
    next.lit = false;
    next.place = "hut";
    next.exposure = 0;
    events.push({ kind: "death" });
  } else {
    next.exposure = state.exposure === 0 ? 1 : 2;
    const sign = next.lit ? "The flame gutters." : "The air tastes of metal.";
    const danger = next.exposure === 1 ? "Bad air! Head back to the ledge." : "Leave now or die.";
    events.push({ kind: "warning", message: `${sign} ${danger}` });
  }
  if (next.place === "hut" && next.stone === "carried") {
    next.won = true;
    events.push({ kind: "win" });
  }
  return { state: next, events };
}
