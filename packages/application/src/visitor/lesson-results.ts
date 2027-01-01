/** Only the names visible to the player belong in the receipt. */
export const lessonResults = {
  teach: (name: string, who = "the other person") => `You taught ${who} ${name}.`,
  read: (thing: string, learned: readonly { name: string }[]) =>
    `You read ${thing} and learned ${learned.map(({ name }) => name).join(", ")}.`,
  encounter: (gesture: string) => `You made the gesture “${gesture}”.`,
  hold: (thing: string, target: string) => `You held ${thing} against ${target}.`,
  pour: (thing: string, target: string) => `You poured from ${thing} onto ${target}.`,
};
