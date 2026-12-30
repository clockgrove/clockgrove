import { sentenceName } from "@clockgrove/contracts";
import { claimOn, claimTerm, ownerId, ownerOf, sameOwner, withheldFrom } from "@clockgrove/domain";
import {
  isSightless,
  knownByFeel,
  ownerInWords,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { lapseNotice } from "@clockgrove/simulator";
import { type AwayAccount, readVisitorAway } from "../../visitor-away.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    owning: true;
  }
  interface LookReads {
    /** What happened to what is theirs since they last did anything (`play_join`). */
    visitorAway(): Promise<AwayAccount | undefined>;
  }
  interface LookFields {
    /** Whose each thing in view is, where the world says: a thing left out is nobody's. */
    readonly owners: readonly {
      id: string;
      name: string;
      /** Whose, in words, naming nobody the looker could not know. */
      whose: string;
      yours?: true;
      /** What made it theirs. */
      by: string;
      /** The owner lets the looker do as they like with it. */
      allowed?: true;
      /** When the looker's own claim on it lapses untended, with its notice once it is due. */
      lapsesAt?: string;
      notice?: string;
    }[];
  }
}

export const owningLookFamily: LookFamily<"owning"> = {
  id: "owning",
  acts({ installed: { policy }, state, visitor: { personaId } }) {
    const me = { kind: "persona", personaId } as const;
    // What is theirs by itself, not by what it is inside.
    const isMine = (world: Parameters<typeof ownerOf>[0], objectId: string) => {
      const found = ownerOf(world, policy.ownership, objectId);
      return found?.on === objectId && sameOwner(found.owner, me);
    };
    const mine = state.entities.some(({ objectId }) => isMine(state, objectId));
    // A claim is kept from lapsing by its holder, whichever side of a game has the thing meanwhile.
    const { entities } = state;
    const lapsing =
      claimTerm(policy.ownership?.claims, "keep") !== undefined &&
      (state.claims ?? []).some(({ place, id }) => place === "thing" && isMine({ entities }, id));
    return [
      ...actsOf("own-claim"),
      ...(lapsing ? actsOf("own-keep") : []),
      ...(mine ? actsOf("own-release", "own-allow", "own-disallow") : []),
    ];
  },
  reads: { visitorAway: (read) => readVisitorAway(read) },
  looks: [
    {
      order: 55,
      show({
        authorization,
        visitor,
        view,
        state,
        person,
        sight: { policy, possessions, observer },
      }) {
        const { spaceId } = view;
        const { personaId, senses } = observer;
        const me = { kind: "persona", personaId } as const;
        const actor = { ...visitor, principalId: authorization.principalId };
        const lit = !isSightless(policy) && !visitorDark(policy, spaceId, state, senses);
        const inView = visitorInView(policy, { state, possessions }, observer, spaceId) ?? [];
        const owners = [...inView].flatMap(([id, { held }]) => {
          const found = ownerOf(state, policy.ownership, id);
          // What someone only has on them is seen to be on them.
          if (!found?.owner || found.by === "kept") return [];
          const { owner } = found;
          const item = visitorItemById(policy, id);
          const seen = item && visitorItem(policy, observer, item, lit);
          // Only a thing they can tell from the rest: not one of a group, nor what the dark hides.
          if (!item || !seen || seen.id !== visitorHandle(policy, item)) return [];
          if (!lit && !held && !knownByFeel(observer, item)) return [];
          const yours = sameOwner(owner, me);
          const claim = yours ? claimOn(state, "thing", id) : undefined;
          const notice = claim && lapseNotice(claim, sentenceName(seen), state.simulationTime);
          const whose = yours
            ? "you"
            : owner.kind === "persona"
              ? person(ownerId(owner)).name
              : ownerInWords(policy, state, { personaId, spaceId, senses }, owner);
          return [
            {
              id: seen.id,
              name: seen.name,
              whose,
              by: found.by,
              ...(yours && { yours }),
              ...(!yours &&
                !withheldFrom(state, policy.ownership, id, me, actor) && {
                  allowed: true as const,
                }),
              ...(claim && { lapsesAt: claim.deadline.toString() }),
              ...(notice && { notice }),
            },
          ];
        });
        return owners.length > 0 ? { owners } : {};
      },
    },
  ],
};
