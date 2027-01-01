import { compositeDisclosure, string } from "@clockgrove/contracts/client";
import { choice, fieldsAt } from "./decode.js";

/** Select an authorized notebook page and optionally an ended game's released account. */
export interface BoardRequest {
  readonly turnMedia: "board";
  readonly before?: string;
  readonly gameId?: string;
}

export const image = fieldsAt("turn")(
  {
    type: choice("image"),
    mimeType: choice("image/png", "image/jpeg", "image/webp"),
    data: string,
  },
  { _meta: compositeDisclosure },
);
