import { ContractDecodeError, string } from "@clockgrove/contracts/client";

export type HearingRequest =
  | {
      readonly turnMedia: "memory";
      readonly sessionId: string;
      readonly sequence: number;
      readonly source: number;
    }
  | {
      readonly turnMedia: "review";
      readonly gameId: string;
      readonly actor: string;
      readonly from: number;
      readonly until: number;
    };

export function clip(value: unknown, path: string) {
  const id = string(value, path);
  if (!/^[0-9a-f]{64}$/u.test(id)) throw new ContractDecodeError(path, "expected a radio id");
  return id;
}
