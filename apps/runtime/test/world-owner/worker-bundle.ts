export const worldOwnerWorker = {
  name: "world-owner",
  main: `${import.meta.dirname}/native.worker.ts`,
  compatibilityDate: "2026-10-01",
  compatibilityFlags: ["nodejs_compat"],
};
