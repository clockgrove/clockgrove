// Frozen requests and expected clarifications approved in issue #536.
export const authoringRequests = [
  { id: "rain", request: "Set rain intensity to 2500.", kind: "rain" },
  {
    id: "pond",
    request: "Create a pond at (50, 50), radius 10, with 500 water and asset.pond-still.",
    kind: "pond",
  },
  { id: "two-dens", request: "Move the den.", question: "Which den do you mean?" },
  { id: "pond-location", request: "Create a pond.", question: "Where should the pond go?" },
] as const;
