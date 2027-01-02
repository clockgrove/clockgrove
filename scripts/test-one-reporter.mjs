// Vitest normally succeeds when a name filter skips every case.
export default class SelectedTest {
  onTestRunStart(specifications) {
    if (
      specifications.length !== 1 ||
      specifications[0].moduleId !== process.env.CLOCKGROVE_SELECTED_TEST
    ) {
      throw new Error(
        `Expected exactly one test file matching ${process.env.CLOCKGROVE_SELECTED_TEST}`,
      );
    }
  }

  onTestRunEnd(modules) {
    if (
      !modules.some((module) =>
        [...module.children.allTests()].some((test) => test.result().state !== "skipped"),
      )
    ) {
      console.error("No test matched the selection. No tests ran.");
      process.exitCode ||= 1;
    }
  }
}
