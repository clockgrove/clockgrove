import { ownerObjectName } from "./routing.js";

/**
 * A call reached an object that is no longer its route's owner (issue 2072). It decided nothing; the
 * route's owner is in `seat`. RPC keeps an error's message and not its class, so the message carries
 * both, and `OwnerMovedError.read` finds them again.
 */
export class OwnerMovedError extends Error {
  constructor(
    readonly route: string,
    readonly seat: string,
  ) {
    super(`owner moved: ${route} ${seat}`);
    this.name = "OwnerMovedError";
  }
  static read(error: unknown): OwnerMovedError | undefined {
    if (error instanceof OwnerMovedError) return error;
    const [, route, seat] =
      /owner moved: (\S+) ([0-9a-f-]{36})$/u.exec(error instanceof Error ? error.message : "") ??
      [];
    return route === undefined || seat === undefined ? undefined : new OwnerMovedError(route, seat);
  }
}

/** The header in which a replaced owner's answer to `fetch` names the seat to ask instead. */
export const OWNER_SEAT_HEADER = "x-clockgrove-owner-seat";

/**
 * The seats this isolate has learned from replaced owners: a hint only. A wrong one is answered with
 * the current seat, and a forgotten one costs one call to the route's first owner.
 */
const seats = new Map<string, string>();
/** Decision: far more owners than one isolate serves at once; the map is then started again. */
const MAX_SEATS = 1000;
/** Decision: the first owner, the one it names, and one more replaced between the two answers. */
const MAX_MOVES = 3;

/**
 * The owner of `route`, whichever object that is now: each call goes to the seat this isolate knows,
 * and follows an owner that has moved. A moved owner decided nothing, so the call is made again as
 * it was. The first owner has the route's own name, so an owner that never moved costs nothing.
 */
export function movableOwner<T extends object>(objectNamed: (name: string) => T, route: string): T {
  const owner = () => objectNamed(ownerObjectName(route, seats.get(route) ?? null));
  const call = async (method: string, args: readonly unknown[]): Promise<unknown> => {
    for (let moves = 0; ; moves += 1) {
      const object = owner() as Record<string, (...given: readonly unknown[]) => Promise<unknown>>;
      let seat: string;
      try {
        // Called on the stub itself: an RPC method taken off its stub is not callable.
        const answer = await object[method]!(
          ...args.map((value) => (value instanceof Request ? value.clone() : value)),
        );
        const moved =
          method === "fetch" && answer instanceof Response
            ? answer.headers.get(OWNER_SEAT_HEADER)
            : null;
        if (moved === null) return answer;
        seat = moved;
        if (moves === MAX_MOVES) throw new OwnerMovedError(route, seat);
      } catch (error) {
        const moved = OwnerMovedError.read(error);
        // Another owner's move, met on the way, is that owner's caller's to follow.
        if (moved === undefined || moved.route !== route || moves === MAX_MOVES) throw error;
        seat = moved.seat;
      }
      if (seats.size >= MAX_SEATS) seats.clear();
      seats.set(route, seat);
    }
  };
  return new Proxy({} as T, {
    get(_target, method) {
      // Not a promise: an async function may return it.
      if (typeof method !== "string" || method === "then") return undefined;
      if ((owner() as Record<string, unknown>)[method] === undefined) return undefined;
      return (...args: readonly unknown[]) => call(method, args);
    },
  });
}
