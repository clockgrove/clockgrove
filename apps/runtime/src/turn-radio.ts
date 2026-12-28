/** Only the in-process MCP adapter may attach a turn to a reauthorized request. */
export interface GuestTurn {
  view: object;
  radio: object;
  moments?: readonly object[];
}
export const guestTurns = new WeakMap<Request, GuestTurn>();
