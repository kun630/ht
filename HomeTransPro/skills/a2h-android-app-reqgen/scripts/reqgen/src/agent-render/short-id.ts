import type { ReqFeature } from "../contracts/index.ts";

/** Stable ids look like `tag:caseId/kind/digest` (see core/stable-id.ts) —
 * the digest is always the final `/`-separated segment. Falls back to the
 * whole id when there is no `/` (test fixtures sometimes use plain strings). */
function digestOf(id: string): string {
  const lastSlash = id.lastIndexOf("/");
  return lastSlash === -1 ? id : id.slice(lastSlash + 1);
}

const MIN_SHORT_ID_LENGTH = 6;

function hasCollisionAt(digests: readonly string[], length: number): boolean {
  const seen = new Set<string>();
  for (const digest of digests) {
    const prefix = digest.slice(0, length);
    if (seen.has(prefix)) return true;
    seen.add(prefix);
  }
  return false;
}

/** Shortest digest-prefix length (starting at 6 hex chars — the same
 * truncation `docs/dump-format.md` already uses for human-readable dumps)
 * that is collision-free across all given digests. Only grows past 6 when
 * this specific set of ids actually collides at that length; for a typical
 * Area's Feature count this never happens (birthday-bound odds are ~0.01%
 * even at 55 Features — the largest Area seen so far). */
function minCollisionFreeLength(digests: readonly string[]): number {
  const maxLength = digests.reduce(
    (max, digest) => Math.max(max, digest.length),
    MIN_SHORT_ID_LENGTH
  );
  for (let length = MIN_SHORT_ID_LENGTH; length < maxLength; length += 1) {
    if (!hasCollisionAt(digests, length)) return length;
  }
  return maxLength;
}

/** Maps each Feature's full stable id to a short id the Agent is asked to
 * echo back instead of the ~20-hex-char digest — short ids are far cheaper
 * for an LLM to reproduce verbatim across many Features in one session.
 * Guaranteed collision-free within this one Feature list. */
export function computeShortIds(
  features: readonly ReqFeature[]
): ReadonlyMap<string, string> {
  const digests = features.map((f) => digestOf(f.id));
  const length = minCollisionFreeLength(digests);
  const result = new Map<string, string>();
  features.forEach((feature, index) => {
    result.set(feature.id, digests[index].slice(0, length));
  });
  return result;
}
