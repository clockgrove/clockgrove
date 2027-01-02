/** A visitor's own words the runtime accepts: 1 to 512 well-formed characters, not only spaces, no NUL. */
// package-export
export function validSpeechText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= 512 &&
    text.trim() !== "" &&
    !text.includes("\u0000") &&
    text.isWellFormed()
  );
}
