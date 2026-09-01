/**
 * Small regex helpers shared across the CLI and the AutoTest tools.
 * Dependency-free so the autotest tools stay zero-dep.
 */

/** Escape all regex metacharacters in `s` so it can be embedded in a `RegExp` literal. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
