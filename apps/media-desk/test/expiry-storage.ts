import { openBlobStore, openFiles } from "@clockgrove/grovestore";
import { groveAnswers, groveKeeper } from "../src/keep.js";

export async function expiryStorage(directory: string) {
  const hold = await openBlobStore("file://" + directory + "/hold");
  const kept = await openBlobStore("file://" + directory + "/kept");
  return {
    keeper: groveKeeper({ hold, kept }),
    answers: groveAnswers(kept),
    async names() {
      const names = [];
      for (const store of [hold, kept])
        for await (const entry of openFiles(store).find({ prefix: "" })) names.push(entry.name);
      return names;
    },
  };
}
