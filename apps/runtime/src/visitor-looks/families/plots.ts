import { readVisitorPlot, type VisitorPlotQuery } from "../../visitor-plot.js";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    plots: true;
  }
  interface LookReads {
    /** The open plot a visitor holds or helps on, and its away report (`shared_plot`). */
    visitorPlot(query: VisitorPlotQuery): ReturnType<typeof readVisitorPlot>;
  }
}

export const plotsLookFamily: LookFamily<"plots"> = {
  id: "plots",
  acts: ({ state }) =>
    state.plots?.length
      ? actsOf(
          "plot-claim",
          "plot-release",
          "plot-allow",
          "plot-water",
          "plot-harvest",
          "plot-clear",
          "plot-plant",
          "plot-fill",
          "trade-offer",
          "trade-accept",
          "trade-decline",
          "trade-withdraw",
        )
      : [],
  reads: {
    visitorPlot: ({ client, visitor, person, ...read }, query) =>
      readVisitorPlot(
        client,
        {
          ...read,
          scope: visitor,
          personaId: visitor.personaId,
          personaName: (id) => person(id).name,
        },
        query,
      ),
  },
};
