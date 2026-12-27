import type { ArtifactStore } from "@clockgrove/application";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { perceivedMedia, readVisitorLeft } from "../../visitor-left.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    playing: true;
  }
  interface LookReads {
    /** Who left the photo, recording or film a visitor names, and when (`shared_who_left`). */
    visitorLeft(
      artifacts: (client: PostgreSqlClient) => ArtifactStore,
      target: string,
      before?: string,
    ): ReturnType<typeof readVisitorLeft>;
  }
}

export const playingLookFamily: LookFamily<"playing"> = {
  id: "playing",
  reads: {
    visitorLeft: ({ client, ...read }, artifacts, target, before) =>
      readVisitorLeft(
        client,
        {
          ...read,
          personaId: read.visitor.personaId,
          perceivedMedia: (id) =>
            perceivedMedia(
              client,
              read.reader,
              artifacts(client),
              read.context,
              read.scope,
              read.stored,
              id,
            ),
        },
        target,
        before,
      ),
  },
};
