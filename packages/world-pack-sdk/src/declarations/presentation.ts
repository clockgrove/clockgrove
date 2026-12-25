import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { list } from "../validation/policy-fields.js";
import { exact } from "../validation/shape.js";
import type { VisitorPolicy } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    presentation: {
      policy: "presentation";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly presentation?: {
      readonly voice: string;
      readonly media: readonly ("text" | "image" | "audio")[];
    };
  }
}

function presentation(value: unknown, path: string): NonNullable<VisitorPolicy["presentation"]> {
  const { voice, media } = exact(value, ["voice", "media"], [], path, "INVALID_POLICY");
  if (typeof voice !== "string" || !voice.trim())
    fail("INVALID_POLICY", `${path}.voice`, "expected a nonblank narrator voice");
  const allowed = list(media, `${path}.media`).map((item, i) => {
    if (item !== "text" && item !== "image" && item !== "audio")
      fail("INVALID_POLICY", `${path}.media[${i}]`, "expected text, image or audio");
    return item;
  });
  if (!allowed.includes("text")) fail("INVALID_POLICY", `${path}.media`, "text is required");
  return { voice, media: allowed };
}

export const presentationDeclaration: VisitorDeclaration<"presentation"> = {
  id: "presentation",
  policy: { presentation: { order: 70, read: presentation } },
};
