/**
 * Reject implementation artefacts that agents occasionally copy from an UTG
 * link label into a user-facing REQ title or access path.  The detector is
 * deliberately conservative: normal English product/UI text is allowed;
 * source coordinates and unspaced framework-style type names are not.
 */

const SOURCE_LOCATION = /(?:[A-Za-z]:[\\/]|(?:[\w.-]+[\\/])+[\w.-]+\.(?:swift|kt|kts|java|xml|tsx?|jsx))(?::\d+(?:-\d+)?)?/iu;

const CODE_IDENTIFIER = /\b[A-Z][A-Za-z0-9]*(?:Activity|Fragment|Controller|Container|View|Screen|Route|Dialog|Sheet|Composable|App|Entry)\b/u;

export type PresentationProblem =
  | "source-location-leaked"
  | "code-identifier-leaked";

export function presentationProblems(value: string): readonly PresentationProblem[] {
  const problems: PresentationProblem[] = [];
  if (SOURCE_LOCATION.test(value)) problems.push("source-location-leaked");
  if (CODE_IDENTIFIER.test(value)) problems.push("code-identifier-leaked");
  return problems;
}

export function isPresentationSafe(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0 && presentationProblems(value).length === 0;
}
