import type { SourceLocation } from "../contracts/common.ts";

/**
 * Versioned, project-independent AndroidX Preference semantics used by the
 * pure-Node scanner. This is deliberately narrower than a framework model:
 * only contracts that can be combined with exact XML/source evidence live
 * here.
 */
export const ANDROIDX_PREFERENCE_CONTRACT_VERSION = "1.0.0" as const;

export const ANDROIDX_LIST_PREFERENCE_CONTRACT_ID =
  `androidx.preference.ListPreference@${ANDROIDX_PREFERENCE_CONTRACT_VERSION}` as const;

const listPreferenceKinds = new Set([
  "ListPreference",
  "DropDownPreference",
  "MultiSelectListPreference"
]);

export function isAndroidxPreferenceKind(kind: string): boolean {
  const leaf = kind.split(".").at(-1) ?? kind;
  return leaf.endsWith("Preference") &&
    !leaf.endsWith("PreferenceCategory") &&
    !leaf.endsWith("PreferenceScreen");
}

export function isAndroidxListPreferenceKind(kind: string): boolean {
  return listPreferenceKinds.has(kind.split(".").at(-1) ?? kind);
}

export function preferenceContractEvidence(
  contractId = ANDROIDX_LIST_PREFERENCE_CONTRACT_ID
): SourceLocation {
  return {
    sourceKind: "generated",
    path: "framework-contracts/androidx-preference.json",
    anchor: contractId,
    range: { startLine: 1, endLine: 1 }
  };
}

export function preferenceStateKey(preferenceKey: string): string {
  return `androidx.preference\u0000preference-key\u0000${preferenceKey}`;
}
