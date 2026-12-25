import { decodePreviewSeedStock, type PreviewSeedStock } from "../changesets/physical.js";
import type { WorldSection } from "../section.js";

declare module "../section.js" {
  interface WorldSections {
    seeding: {
      policy: "previewSeedStock";
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    readonly previewSeedStock?: PreviewSeedStock;
  }
}

export const seedingSection: WorldSection<"seeding"> = {
  id: "seeding",
  policy: {
    previewSeedStock: {
      order: 40,
      check: (policy) => {
        decodePreviewSeedStock(policy.previewSeedStock);
      },
      decode: (value) => decodePreviewSeedStock(value),
    },
  },
};
