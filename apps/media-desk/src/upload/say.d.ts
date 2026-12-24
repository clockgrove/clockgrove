// Types of the page's plain-words module, which the browser runs as it is.
export type Kind = "photo" | "sound";
export type Keep = "file" | "words";
export interface TicketClaims {
  readonly kind: Kind;
  readonly keep: Keep;
  readonly exp: number;
}
export type PageState =
  | "incomplete"
  | "expired"
  | "chosen"
  | "none"
  | "checking"
  | "passed"
  | "refused"
  | "used"
  | "failed";
export function readTicket(fragment: unknown): TicketClaims | undefined;
export function describe(claims: { readonly kind: Kind; readonly keep: Keep }): {
  readonly title: string;
  readonly where: string;
  readonly checks: string;
  readonly who: string;
  readonly choose: string;
  readonly make: string;
  readonly accept: string;
};
export function answerState(answer: unknown): {
  readonly state: PageState;
  readonly reason?: string;
};
export function say(state: {
  readonly state: PageState;
  readonly kind?: Kind;
  readonly reason?: string;
}): string;
