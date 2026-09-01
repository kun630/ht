/** JSON values retained verbatim from the upstream UTG workspace. */
export type UtgJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly UtgJsonValue[]
  | UtgJsonObject;

export interface UtgJsonObject {
  readonly [key: string]: UtgJsonValue;
}

export type UtgTransitionClass = "user" | "structural" | "state";

/** Status lifecycle shared by the current static + crawler UTG protocol. */
export type UtgLifecycleStatus =
  | "static-only"
  | "confirmed"
  | "dynamic-only"
  | "unreachable"
  | "blocked";

export type UtgProvenance = string | readonly string[];

export interface UtgTransitionDescriptor {
  readonly mechanism: string;
  readonly trigger: string;
  readonly args: UtgJsonObject;
}

export interface ImportedUtgGuard extends UtgJsonObject {
  readonly text: string;
  readonly kind: string;
}

/**
 * An immutable Area anchor copied from one upstream UTG node. `raw` keeps the
 * complete upstream record so a newer optional field is never discarded by
 * this adapter.
 */
export interface ImportedUtgNode {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly name?: string;
  readonly fqn?: string;
  readonly declaredAt?: string;
  readonly status: UtgLifecycleStatus;
  readonly provenance: UtgProvenance;
  readonly confidence?: number;
  readonly raw: UtgJsonObject;
}

/**
 * A stable view of one upstream UTG link. UTG links have no edge id, so the
 * adapter derives `id` from their semantic JSON content without using array
 * position. Parallel links remain distinct as long as their semantic content
 * differs.
 */
export interface ImportedUtgLink {
  readonly id: string;
  readonly sourceAreaRef: string;
  readonly targetAreaRef: string;
  readonly mechanism: string;
  readonly trigger: string;
  readonly guard: ImportedUtgGuard | null;
  readonly args: UtgJsonObject;
  readonly status: UtgLifecycleStatus;
  readonly provenance: UtgProvenance;
  readonly confidence: number;
  readonly transitionClass: UtgTransitionClass;
  readonly raw: UtgJsonObject;
}

export interface ImportedUtgPathStep {
  readonly action: string;
  readonly label: string | null;
  readonly sourceAreaRef?: string;
  readonly targetAreaRef: string;
  readonly targetKind: string;
  readonly guard: ImportedUtgGuard | null;
  readonly labelAlt?: string;
  readonly labelSource?: string;
  readonly labelAmbiguous?: boolean;
  readonly nlHint?: string;
  readonly actionSource?: string;
  readonly nonGesture?: boolean;
  /**
   * All links compatible with this path step. Empty for `launch` and for an
   * upstream-synthesized embedded path whose containment edge is absent.
   */
  readonly linkRefs: readonly string[];
  readonly raw: UtgJsonObject;
}

export interface ImportedUtgPath {
  readonly targetAreaRef: string;
  readonly kind: string;
  readonly clicks: number;
  readonly labels: readonly (string | null)[];
  readonly steps: readonly ImportedUtgPathStep[];
  readonly pathText: string;
  readonly nlPathText?: string;
  readonly entryRootAreaRef?: string;
  readonly raw: UtgJsonObject;
}

export const UTG_TOPOLOGY_CONTRACT_VERSION = "1.0.0" as const;

/** Frozen page topology consumed by StageM. Nodes are the only Area set. */
export interface ImportedUtgTopology {
  readonly contractVersion: typeof UTG_TOPOLOGY_CONTRACT_VERSION;
  readonly directed: true;
  readonly multigraph: true;
  readonly rootAreaRef: string;
  readonly entryRootAreaRefs: readonly string[];
  readonly nodes: readonly ImportedUtgNode[];
  readonly links: readonly ImportedUtgLink[];
  readonly canonicalPaths: readonly ImportedUtgPath[];
  readonly unreachableAreaRefs: readonly string[];
}

export interface UtgWorkspaceHashes {
  readonly utg: string;
  readonly clickPaths: string;
  readonly fingerprint: string;
}

export interface ImportedUtgWorkspace {
  readonly topology: ImportedUtgTopology;
  readonly hashes: UtgWorkspaceHashes;
}
