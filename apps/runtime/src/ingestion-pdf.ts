import type { IngestionPdfExtractor } from "@clockgrove/application";
import { extractText, getDocumentProxy } from "unpdf";

/**
 * The pinned PDF extractor (#545): `unpdf`, which bundles Mozilla pdf.js for Workers with no native
 * binary or install script (docs/runbooks/development.md). `version` is the exact release pinned in
 * this package's package.json; chunks record it, so a new release re-extracts nothing silently.
 */
export const unpdfExtractor: IngestionPdfExtractor = {
  name: "unpdf",
  version: "2.2.3",
  async pages(bytes) {
    // pdf.js transfers (detaches) the buffer it is given: hand it a copy.
    const document = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const { text } = await extractText(document, { mergePages: false });
      return text;
    } finally {
      await document.cleanup();
    }
  },
};
