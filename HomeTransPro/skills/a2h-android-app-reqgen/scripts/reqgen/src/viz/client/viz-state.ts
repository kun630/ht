import type { SourceAnchor } from "../contracts.js";

export interface VizState {
  readonly leftMode: "source" | "dump";
  readonly selectedDumpLine: number | null;
  readonly selectedSourcePath: string | null;
  readonly anchor: SourceAnchor | null;
  readonly coverageArtifact: "area-graph" | null;
}

export type VizStateEvent =
  | { readonly type: "left-mode"; readonly mode: "source" | "dump" }
  | { readonly type: "source-open"; readonly path: string }
  | { readonly type: "dump-select"; readonly line: number; readonly anchor?: SourceAnchor }
  | { readonly type: "anchor-select"; readonly anchor: SourceAnchor }
  | { readonly type: "coverage-activate"; readonly artifact: "area-graph" };

export function createVizState(): VizState {
  return {
    leftMode: "dump",
    selectedDumpLine: null,
    selectedSourcePath: null,
    anchor: null,
    coverageArtifact: null
  };
}

function anchorSource(state: VizState, anchor: SourceAnchor): string | null {
  return anchor?.path ?? state.selectedSourcePath;
}

export function transitionVizState(state: VizState, event: VizStateEvent): VizState {
  switch (event.type) {
    case "left-mode":
      if (event.mode !== "source" && event.mode !== "dump") {
        throw new Error(`Unsupported left mode: ${event.mode}`);
      }
      return { ...state, leftMode: event.mode };
    case "source-open":
      return { ...state, selectedSourcePath: event.path };
    case "dump-select":
      return {
        ...state,
        selectedDumpLine: event.line,
        ...(event.anchor ? {
          anchor: event.anchor,
          selectedSourcePath: anchorSource(state, event.anchor)
        } : {})
      };
    case "anchor-select":
      return {
        ...state,
        anchor: event.anchor,
        selectedSourcePath: anchorSource(state, event.anchor)
      };
    case "coverage-activate":
      if (event.artifact !== "area-graph") {
        throw new Error(`Unsupported coverage Artifact: ${event.artifact}`);
      }
      return { ...state, coverageArtifact: event.artifact };
    default: {
      const exhaustive: never = event;
      throw new Error(`Unsupported Viz state event: ${String(exhaustive)}`);
    }
  }
}
