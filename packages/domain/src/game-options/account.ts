// game-order: before lifecycle
import { z } from "zod";
import {
  distinct,
  type GameOption,
  type GamePerson,
  id,
  ids,
  MAX_GAME_PLAYERS,
  person,
  personFields,
  personOf,
  samePerson,
} from "../game-option.js";
import type { GamePlayer } from "../games.js";
import { sha256Hex } from "../sha256.js";

/** One ordered question per game. Bound both the confirmation and its notebook lookups. */
export const MAX_ACCOUNT_CLAIMS = 8;
// package-export
export interface AccountClaim {
  readonly ask: string;
  readonly event: string;
  readonly answer: "person" | "thing" | "place";
  readonly role?: "actor" | "target";
}

interface AccountAnswer {
  readonly answer: string;
  readonly citation: string;
}

/** Prepared by the command owner from the visitor's notebook and the record in play. */
// package-export
export interface AccountEvidence {
  readonly head: bigint;
  readonly claims: readonly AccountClaim[];
  readonly learned: readonly string[];
  readonly record: readonly {
    readonly answer: string | null;
    readonly causes: readonly string[];
  }[];
  /** The players out of play now: the others agree without them, and without what they learned. */
  readonly away?: readonly GamePerson[];
}

interface AccountProposal {
  readonly proposal: string;
  /** Citations to cover together, or null if the account as a whole misses the record. */
  readonly required: readonly string[] | null;
}
interface Confirmation extends GamePerson {
  readonly learned: readonly string[];
}

declare module "../games.js" {
  interface GameDeclaration {
    readonly question?: readonly AccountClaim[];
  }
  interface OpenGame {
    readonly accountHeld?: boolean;
    readonly pending?:
      | (AccountProposal & { readonly confirmations: readonly Confirmation[] })
      | null;
  }
  interface GameOptionFacts {
    account: AccountProposal & {
      readonly action: "game-account";
      readonly learned: readonly string[];
      readonly held?: boolean;
    };
  }
}
declare module "../game-option.js" {
  interface GameOptionActs {
    account: {
      readonly kind: "game-account";
      readonly gameId: string;
      readonly answers: readonly AccountAnswer[];
    };
  }
}

/** A departure can leave everyone in agreement, but takes that player's evidence away. */
function accountVerdict(
  players: readonly GamePlayer[],
  confirmations: readonly Confirmation[],
  required: readonly string[] | null,
): boolean | undefined {
  const active = players
    .filter((player) => player.status === "playing")
    .map((player) => confirmations.find((one) => samePerson(one, player)));
  if (!active.length || active.some((one) => !one)) return undefined;
  return required?.every((id) => active.some((one) => one?.learned.includes(id))) ?? false;
}

// Decision: bound ids as for notebook subjects, leaving room for an event suffix.
const accountId = id.max(512);
// package-export
export const accountAction = z.strictObject({
  kind: z.literal("game-account"),
  gameId: accountId,
  answers: z
    .array(z.strictObject({ answer: accountId, citation: accountId }))
    .min(1)
    .max(MAX_ACCOUNT_CLAIMS),
});
const learned = ids(MAX_ACCOUNT_CLAIMS);
const CODE = "INVALID_POLICY";
const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

export const option: GameOption = {
  keys: ["question"],
  reader:
    ({ each, record, told, text, oneOf, fail, eventNames }) =>
    ({ raw, at }) => {
      if (raw.question === undefined) return {};
      const question = each(
        raw.question,
        `${at}.question`,
        MAX_ACCOUNT_CLAIMS,
        (value, path): AccountClaim => {
          const claim = record(value, path, ["ask", "event", "answer"], ["role"]);
          const ask = told(claim.ask, `${path}.ask`);
          const event = text(claim.event, `${path}.event`, CODE);
          const answer = oneOf(claim.answer, `${path}.answer`, ["person", "thing", "place"]);
          if (["joined", "moved", "pickup", "drop"].includes(event)) {
            if (
              claim.role !== undefined ||
              (answer === "thing" && event !== "pickup" && event !== "drop")
            )
              fail(CODE, path, "expected a role supplied by the visitor event");
            return { ask, event, answer };
          }
          const role = oneOf(claim.role, `${path}.role`, ["actor", "target"]);
          if (answer === "place" || !eventNames(event, role))
            fail(CODE, path, "expected a person or thing in a declared world event role");
          return { ask, event, answer, role };
        },
      );
      return { question };
    },
  open: {
    accountHeld: z.boolean().optional(),
    pending: z
      .strictObject({
        proposal: id,
        required: learned.nullable(),
        confirmations: distinct(
          z.strictObject({ ...personFields, learned }),
          MAX_GAME_PLAYERS,
          (one) => JSON.stringify([one.personaId, one.worldMembershipId, one.principalId]),
        ),
      })
      .nullish(),
  },
  leaving({ pending }, who, remaining) {
    if (!pending) return {};
    const confirmations = pending.confirmations.filter((one) => !samePerson(one, who));
    const held = accountVerdict(remaining, confirmations, pending.required);
    return held === undefined
      ? { pending: { ...pending, confirmations } }
      : { pending: null, accountHeld: held };
  },
  acts: [
    {
      kind: "game-account",
      fields: ["gameId", "answers"],
      schema: accountAction,
      decide(game, open, member, action, evidence) {
        if (action.kind !== "game-account") throw new Error("expected a game account");
        const { kind, gameId, answers } = action;
        if (!game.question || open.since === undefined || open.accountHeld)
          return no("no-question", "There is no open question here.");
        if (!evidence || JSON.stringify(game.question) !== JSON.stringify(evidence.claims))
          return no("unavailable", "The record is unavailable.");
        // A vote binds the question, answers and citations, including their order.
        const proposal = sha256Hex(
          new TextEncoder().encode(
            JSON.stringify([
              game.question,
              answers.map(({ answer, citation }) => [answer, citation]),
            ]),
          ),
        );
        const player = personOf(member);
        const previous = open.pending?.proposal === proposal ? open.pending.confirmations : [];
        const known = [
          ...new Set(
            answers.map((one) => one.citation).filter((id) => evidence.learned.includes(id)),
          ),
        ];
        const votes = [
          ...previous.filter((one) => !samePerson(one, player)),
          { ...player, learned: known },
        ];
        const matches =
          answers.length === game.question.length &&
          answers.every(({ answer, citation }, i) => {
            const recorded = evidence.record[i];
            return recorded?.answer === answer && recorded.causes.includes(citation);
          });
        const required = matches ? [...new Set(answers.map((one) => one.citation))] : null;
        const here = open.players.filter(
          (one) => !evidence.away?.some((other) => samePerson(one, other)),
        );
        const held = accountVerdict(here, votes, required);
        return {
          ok: true,
          fact: {
            action: kind,
            ...player,
            gameId,
            proposal,
            learned: known,
            required,
            ...(held !== undefined && { held }),
          },
        };
      },
    },
  ],
  facts: [
    {
      schema: z.strictObject({
        action: z.literal("game-account"),
        ...person,
        proposal: id,
        required: learned.nullable(),
        learned,
        held: z.boolean().optional(),
      }),
      apply({ open, fact, changed }) {
        if (fact.action !== "game-account") throw new Error("expected a game account");
        const { proposal, required, held } = fact;
        if (held !== undefined) return changed({ pending: null, accountHeld: held });
        const previous = open.pending?.proposal === proposal ? open.pending.confirmations : [];
        return changed({
          pending: {
            proposal,
            required,
            confirmations: [
              ...previous.filter((one) => !samePerson(one, fact)),
              { ...personOf(fact), learned: fact.learned },
            ],
          },
        });
      },
      receipt: (fact) =>
        fact.action === "game-account" && fact.held !== undefined ? { held: fact.held } : {},
    },
  ],
};
