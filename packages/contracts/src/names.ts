/** A name as its author has it read in a sentence. */
export function sentenceName(
  { name, article }: { readonly name: string; readonly article?: string; readonly proper?: true },
  initial = false,
): string {
  if (article === undefined) return name;
  return `${initial ? article.charAt(0).toUpperCase() + article.slice(1) : article} ${name}`;
}
