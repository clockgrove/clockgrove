import type { GamePerson, OwnershipPolicy } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** Whose things are whose, as the world's behaviour policy says ([ownership](../../../../domain/docs/ownership.md)). */
    readonly ownership?: OwnershipPolicy;
    /** Authenticated visitor for side consent, populated only during adjudication. */
    readonly gameActor?: GamePerson;
    /**
     * More than one player has been in the world, so harm to what is another's needs their yes
     * (`withOwners`). Absent, no one's is asked.
     */
    readonly consent?: true;
  }
}
