import { decodeOpaqueId } from "@clockgrove/contracts";

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const desk = decodeOpaqueId("beacon.desk", "ObjectId");
export const swing = { kind: "use", use: "strike", toolId: hammer, targetId: desk } as const;
export const north = { kind: "move", exit: "north" } as const;
export const claim = (
  result: "good" | "fair" | "poor",
  action: typeof swing = swing,
) => ({
  kind: "try",
  result,
  action,
} as const);

/** A hammer swung at the desk: a good swing rings true, a poor one glances off and does nothing. */
export const swingTest = {
  id: "swing",
  act: { kind: "use", use: "strike", targetId: "beacon.desk" },
  does: "Swing the hammer at the desk.",
  good: { happens: true, words: "The hammer rings true." },
  fair: { happens: true, words: "The hammer lands." },
  poor: { happens: false, words: "The hammer glances off." },
};

/** What one player sent, in order. */
export const RECORDED_TRIES = [
  claim("poor"),
  claim("good"),
  claim("good"),
  { kind: "try", result: "perfect", action: swing } as never,
  north,
  claim("good"),
] as const;
