/** The actions open to a guest in any place: looking around it and waiting there. */
export function placeActions(placeId: unknown) {
  return [
    { kind: "look", placeId },
    { kind: "wait", placeId },
  ];
}
