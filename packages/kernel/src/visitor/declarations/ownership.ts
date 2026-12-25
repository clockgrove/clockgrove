import type { OwnershipPolicy } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** Whose things are whose, as the world's behaviour policy says ([ownership](../../../../domain/docs/ownership.md)). */
    readonly ownership?: OwnershipPolicy;
    /**
     * More than one player has been in the world, so harm to what is another's needs their yes
     * (`withOwners`). Absent, no one's is asked.
     */
    readonly consent?: true;
  }
}
