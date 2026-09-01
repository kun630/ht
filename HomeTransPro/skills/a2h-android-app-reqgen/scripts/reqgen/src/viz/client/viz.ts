import { createVizApi } from "./viz-api.js";
import { createDumpView, createSourceView } from "./viz-code-view.js";
import { formatBytes } from "./viz-format.js";
import { setupProjectExplorerHandoff } from "./viz-handoff.js";
import { setupSplitters } from "./viz-splitters.js";
import { createVizState, transitionVizState } from "./viz-state.js";
import type { VizState, VizStateEvent } from "./viz-state.js";
import { createDumpTree, createSourceTree } from "./viz-tree.js";
import type {
  AreaGraphArtifactView,
  DumpStructureRow,
  SourceAnchor,
  SourceCoverageFile,
  SourceLeafEntry,
  SourceFilePreview
} from "../contracts.js";

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Artifact Viz element is missing: #${id}`);
  return node as T;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const api = createVizApi();
let state: VizState = createVizState();
let artifact: AreaGraphArtifactView | null = null;
let dumpTree: ReturnType<typeof createDumpTree> | null = null;
let sourceTree: ReturnType<typeof createSourceTree> | null = null;
let sourceRequest = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const dispatch = (event: VizStateEvent): VizState => {
  state = transitionVizState(state, event);
  return state;
};

const dumpView = createDumpView({
  viewport: byId("dump-viewport"),
  layer: byId("dump-layer"),
  spacer: byId("dump-spacer"),
  onAnchor: (anchor, line) => selectAnchor(anchor, line)
});
const sourceView = createSourceView({
  viewport: byId("source-viewport"),
  layer: byId("source-layer"),
  spacer: byId("source-spacer")
});

function setConnection(text: string, error = false): void {
  const node = byId("connection-state");
  node.classList.toggle("error", error);
  const label = node.querySelector<HTMLElement>("span:last-child");
  if (label) label.textContent = text;
}

function showToast(message: string): void {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2_600);
}

function setEmpty(
  title: string,
  detail: string,
  { loading = false }: { readonly loading?: boolean } = {}
): void {
  sourceView.clear();
  const empty = byId("source-empty");
  byId("empty-title").textContent = title;
  byId("empty-detail").textContent = detail;
  empty.classList.toggle("loading-sheen", loading);
  empty.hidden = false;
}

function showSource(): void {
  const empty = byId("source-empty");
  empty.classList.remove("loading-sheen");
  empty.hidden = true;
  document.body.classList.add("has-source");
}

function coverageFor(path: string): SourceCoverageFile | null {
  if (state.coverageArtifact !== "area-graph") return null;
  return artifact?.coverage.files.find((file) => file.path === path) ?? null;
}

function sourceMeta(file: SourceFilePreview, coverage: SourceCoverageFile | null): string {
  const base = `${file.lineCount.toLocaleString()} 行 · ${formatBytes(file.size)}`;
  return coverage
    ? `${base} · 覆盖 ${coverage.covered}/${coverage.source} (${coverage.percent})`
    : `${base} · 无 SourceCov 记录`;
}

async function openSource(path: string, nextAnchor: SourceAnchor | null = null): Promise<void> {
  if (nextAnchor) dispatch({ type: "anchor-select", anchor: nextAnchor });
  dispatch({ type: "source-open", path });
  const request = ++sourceRequest;
  byId("source-path").textContent = path;
  byId("source-meta").textContent = "读取中…";
  setEmpty("读取源码", path, { loading: true });
  document.body.classList.add("has-source");
  try {
    const file = await api.sourceFile(path);
    if (request !== sourceRequest) return;
    const coverage = coverageFor(path);
    const activeAnchor = state.anchor?.path === path ? state.anchor : null;
    sourceView.setFile(file, coverage, activeAnchor);
    byId("source-meta").textContent = sourceMeta(file, coverage);
    showSource();
  } catch (error: unknown) {
    if ((error instanceof Error && error.name === "AbortError") || request !== sourceRequest) return;
    byId("source-meta").textContent = "读取失败";
    setEmpty("无法读取源码", errorMessage(error));
  }
}

function showUnavailable(entry: SourceLeafEntry): void {
  if (entry.preview.available) return;
  sourceRequest += 1;
  api.cancelSource();
  dispatch({ type: "source-open", path: entry.path });
  byId("source-path").textContent = entry.path;
  byId("source-meta").textContent = `${formatBytes(entry.size)} · 无预览`;
  const reason = sourceTree?.reasonText(entry.preview.reason) ?? "此文件无预览";
  setEmpty("已跳过文件预览", `${reason}。文件仍保留在原始目录树中。`);
  document.body.classList.add("has-source");
}

function selectDumpRow(row: DumpStructureRow): void {
  dispatch({
    type: "dump-select",
    line: row.line,
    ...(row.anchor ? { anchor: row.anchor } : {})
  });
  dumpTree?.selectLine(row.line);
  dumpView.selectLine(row.line);
  byId("dump-selection").textContent = `L${row.line} · ${row.label}`;
  if (row.anchor?.path) {
    void openSource(row.anchor.path, row.anchor);
  } else if (row.anchor) {
    showToast(`@${row.anchor.displayPath} 无法唯一映射到 SourceCov 文件`);
  }
}

function selectAnchor(anchor: SourceAnchor, line: number): void {
  dispatch({ type: "anchor-select", anchor });
  const row = artifact?.structure.find((candidate) => candidate.line === line);
  if (row) {
    dumpTree?.selectLine(line);
    byId("dump-selection").textContent = `L${line} · ${row.label}`;
  }
  dumpView.selectLine(line);
  if (anchor.path) void openSource(anchor.path, anchor);
  else showToast(`@${anchor.displayPath} 无法唯一映射到 SourceCov 文件`);
}

function selectSourceEntry(entry: SourceLeafEntry): void {
  if (entry.preview.available === false) {
    showUnavailable(entry);
    return;
  }
  void openSource(entry.path);
}

function setupModeTabs(): void {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-left-mode]")];
  const selectMode = (mode: "source" | "dump"): void => {
    dispatch({ type: "left-mode", mode });
    byId("source-tree").hidden = mode !== "source";
    byId("dump-tree").hidden = mode !== "dump";
    buttons.forEach((button) => {
      const selected = button.dataset.leftMode === mode;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-selected", String(selected));
    });
    byId("nav-counter").textContent = mode === "dump" ? "STRUCTURE" : "LAZY TREE";
  };
  buttons.forEach((button) => button.addEventListener("click", () => {
    const mode = button.dataset.leftMode;
    if (mode === "source" || mode === "dump") selectMode(mode);
  }));
}

async function boot(): Promise<void> {
  setupModeTabs();
  setupSplitters(byId("workspace"));
  setupProjectExplorerHandoff({
    form: byId<HTMLFormElement>("handoff-form"),
    input: byId<HTMLInputElement>("question-input"),
    getContext: () => ({
      selectedSourcePath: state.selectedSourcePath,
      anchor: state.anchor
    }),
    notify: showToast
  });
  byId("source-close").addEventListener("click", () => document.body.classList.remove("has-source"));

  try {
    const [meta, loadedArtifact] = await Promise.all([api.meta(), api.artifact()]);
    artifact = loadedArtifact;
    dispatch({ type: "coverage-activate", artifact: "area-graph" });
    byId("project-name").textContent = meta.project;
    byId("coverage-summary").textContent =
      `SourceCov ${artifact.coverage.covered.toLocaleString()} / ${artifact.coverage.source.toLocaleString()} · ${artifact.coverage.percent}`;
    byId("dump-counter").textContent = `${artifact.dumpLines.length.toLocaleString()} LINES`;
    dumpView.setArtifact(artifact);
    dumpTree = createDumpTree({
      container: byId("dump-tree"),
      rows: artifact.structure,
      onSelect: selectDumpRow
    });
    sourceTree = createSourceTree({
      container: byId("source-tree"),
      project: meta.project,
      listDirectory: api.sourceTree,
      onSelect: selectSourceEntry
    });
    setConnection("本地产物已就绪");

    const firstCovered = artifact.coverage.files.find((file) => file.lines.length > 0)
      ?? artifact.coverage.files[0];
    if (firstCovered) void openSource(firstCovered.path);
  } catch (error: unknown) {
    setConnection("加载失败", true);
    byId("dump-tree").replaceChildren();
    const message = document.createElement("div");
    message.className = "tree-message error";
    message.textContent = `Artifact 加载失败：${errorMessage(error)}`;
    byId("dump-tree").append(message);
    setEmpty("无法启动 Artifact Viz", errorMessage(error));
  }
}

void boot();
