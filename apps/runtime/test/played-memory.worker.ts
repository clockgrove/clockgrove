import { SpaceDO as LocalSpace } from "../local/world-entry.js";

export * from "../local/world-entry.js";
export { default } from "../local/world-entry.js";

// Hold the first drink at the day boundary. The next rule uses the same keeper's
// learned inputs, already cached by the advance that produced the drink.
export class SpaceDO extends LocalSpace {
  private readonly gate = Promise.withResolvers<void>();
  private phase: "before" | "held" | "released" | "done" = "before";

  protected override async perceptionPass() {
    if (this.phase === "held") {
      console.log("memory held");
      await this.gate.promise;
    }
  }

  protected override settledPerceptions() {
    if (this.phase === "held") {
      console.log("memory read");
      this.phase = "released";
      this.gate.resolve();
    }
    return super.settledPerceptions();
  }

  protected override placeJournalHooks() {
    return {
      afterCommit: async (ids: readonly string[]) => {
        console.log("memory saved", ids[0]);
        if (
          this.phase === "before" &&
          ids[0]?.startsWith("trusted:advance:") &&
          ids[0].endsWith(":86400000")
        )
          this.phase = "held";
      },
      beforeWrite: async (ids: readonly string[]) => {
        console.log("memory attempt", ids[0]);
        // Also force the race if the owner skips the wait. In that case the
        // episode lands after simulation and PostgreSQL refuses the stale batch.
        if (
          (this.phase === "held" || this.phase === "released") &&
          ids[0]?.startsWith("trusted:rule:")
        ) {
          this.phase = "done";
          this.gate.resolve();
          await super.settledPerceptions();
        }
      },
    };
  }
}
