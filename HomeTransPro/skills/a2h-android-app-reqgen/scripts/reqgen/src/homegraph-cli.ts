// Keep HomeGraph invocations project-local and deterministic across shells.
// The imported CLI consumes the unchanged process.argv after this environment
process.env.HOMEGRAPH_TELEMETRY = "0";

await import("homegraph/dist/bin/homegraph.js");
