export type NoPreviewReason = "too-large" | "too-many-lines" | "binary" | "symlink";

export type PreviewAvailability =
  | { readonly available: true; readonly lineCount: number }
  | { readonly available: false; readonly reason: NoPreviewReason };

export interface SourceAnchor {
  readonly displayPath: string;
  readonly path?: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface DumpStructureRow {
  readonly line: number;
  readonly depth: number;
  readonly label: string;
  readonly anchor?: SourceAnchor;
}

export interface SourceCoverageFile {
  readonly path: string;
  readonly covered: number;
  readonly source: number;
  readonly percent: string;
  readonly lines: readonly number[];
}

export interface AreaGraphArtifactView {
  readonly dumpLines: readonly string[];
  readonly structure: readonly DumpStructureRow[];
  readonly coverage: {
    readonly covered: number;
    readonly source: number;
    readonly percent: string;
    readonly files: readonly SourceCoverageFile[];
  };
}

export interface ArtifactMeta {
  readonly artifact: "area-graph";
  readonly project: string;
  readonly limits: {
    readonly maxPreviewBytes: number;
    readonly maxPreviewLines: number;
  };
}

interface SourceTreeEntryBase {
  readonly name: string;
  readonly path: string;
}

export interface SourceDirectoryEntry extends SourceTreeEntryBase {
  readonly kind: "directory";
}

export interface SourceFileEntry extends SourceTreeEntryBase {
  readonly kind: "file";
  readonly size: number;
  readonly preview: PreviewAvailability;
}

export interface SourceSymlinkEntry extends SourceTreeEntryBase {
  readonly kind: "symlink";
  readonly size: number;
  readonly preview: {
    readonly available: false;
    readonly reason: "symlink";
  };
}

export type SourceLeafEntry = SourceFileEntry | SourceSymlinkEntry;
export type SourceTreeEntry = SourceDirectoryEntry | SourceLeafEntry;

export interface SourceTreeResponse {
  readonly path: string;
  readonly entries: readonly SourceTreeEntry[];
}

export interface SourceFilePreview {
  readonly path: string;
  readonly size: number;
  readonly lineCount: number;
  readonly content: string;
}
