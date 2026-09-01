export function createVizState() {
    return {
        leftMode: "dump",
        selectedDumpLine: null,
        selectedSourcePath: null,
        anchor: null,
        coverageArtifact: null
    };
}
function anchorSource(state, anchor) {
    return anchor?.path ?? state.selectedSourcePath;
}
export function transitionVizState(state, event) {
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
            const exhaustive = event;
            throw new Error(`Unsupported Viz state event: ${String(exhaustive)}`);
        }
    }
}
