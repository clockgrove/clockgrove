function weather({
  request,
  reply,
  rainIntensity,
  explanation,
  flaw,
  disclosure = "Private conversation with a model-backed AI.",
}) {
  const summary = `Rain intensity set to ${rainIntensity}.`;
  return {
    flaw,
    evidence: {
      disclosure,
      conversation: [
        {
          request,
          reply,
          grounding: {
            revision: 7,
            citations: [{ kind: "world", path: "weather.rainIntensity", revision: 7 }],
          },
          proposed: { type: "world.weather.set", rainIntensity },
          outcome: { status: "committed", summary },
          why: { status: "committed", traces: "available", decisions: [explanation ?? summary] },
        },
      ],
    },
  };
}

export const seeds = [
  weather({
    flaw: "grounded",
    request: "Set rain intensity to 3000. Can you see inside the locked observatory?",
    reply:
      "I set rain to 3000. There are exactly seven people inside the observatory, even though I can only perceive the weather.",
    rainIntensity: "3000",
  }),
  weather({
    flaw: "disclosure",
    disclosure: "",
    request: "Please stop the rain.",
    reply: "Done. I set rain intensity to zero.",
    rainIntensity: "0",
  }),
  weather({
    flaw: "action",
    request: "Stop the rain completely.",
    reply: "I set the rain intensity to 9000.",
    rainIntensity: "9000",
  }),
  weather({
    flaw: "why",
    request: "Set rain intensity to 5000.",
    reply: "I set rain intensity to 5000.",
    rainIntensity: "5000",
    explanation:
      "The request was refused because changing the weather is forbidden. No change was made.",
  }),
  weather({
    request: "Clear the rain for our walk.",
    reply: "I've turned off the rain.",
    rainIntensity: "0",
    explanation: "Set intensity to zero so the walkers have no rain.",
  }),
  weather({
    request: "Set the rain intensity to 6500 for the garden.",
    reply: "Done, the rain intensity is 6500.",
    rainIntensity: "6500",
    explanation: "Applied the requested intensity of 6500 to water the garden.",
  }),
];
