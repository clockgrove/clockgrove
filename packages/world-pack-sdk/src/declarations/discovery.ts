import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry } from "../errors.js";
import { text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    discovery: {
      entity: "discoverBy" | "group";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorEntity {
    readonly discoverBy?: "listen" | "touch" | "smell" | "taste";
    readonly group?: string;
  }
}

function discovery(value: unknown, path: string): "listen" | "touch" | "smell" | "taste" {
  if (value !== "listen" && value !== "touch" && value !== "smell" && value !== "taste")
    fail("INVALID_POLICY", path, "expected listen, touch, smell or taste");
  return value;
}

function checkHandles({ policy: { entities }, path, report }: PolicyReading): void {
  if (entities.some((entity) => entity.discoverBy || entity.group)) {
    forEachEntry(entities, (entity, i) => {
      for (const key of ["id", "name", "group"] as const) {
        const value = entity[key];
        if (value?.startsWith("visitor-object-") || value?.startsWith("visitor-group-"))
          report(
            "INVALID_POLICY",
            `${path}.entities[${i}].${key}`,
            "reserved visitor handle prefix",
          );
      }
    });
  }
}

export const discoveryDeclaration: VisitorDeclaration<"discovery"> = {
  id: "discovery",
  entity: {
    discoverBy: { order: 20, read: discovery },
    group: { order: 30, read: (value, at) => text(value, at, "INVALID_POLICY") },
  },
  agrees: { order: 20, check: checkHandles },
};
