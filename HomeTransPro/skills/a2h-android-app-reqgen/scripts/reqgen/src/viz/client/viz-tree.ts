import { formatBytes, noPreviewReasonText } from "./viz-format.js";
import type {
  DumpStructureRow,
  SourceDirectoryEntry,
  SourceLeafEntry,
  SourceTreeEntry,
  SourceTreeResponse
} from "../contracts.js";

function nodeIcon(kind: string): HTMLSpanElement {
  const icon = document.createElement("span");
  icon.className = `tree-icon ${kind}`;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function disclosure(open = false): HTMLSpanElement {
  const marker = document.createElement("span");
  marker.className = `disclosure${open ? " open" : ""}`;
  marker.textContent = "›";
  marker.setAttribute("aria-hidden", "true");
  return marker;
}

function loadingRow(text: string): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "tree-message loading-sheen";
  row.textContent = text;
  return row;
}

export function createSourceTree({
  container,
  project,
  listDirectory,
  onSelect
}: {
  readonly container: HTMLElement;
  readonly project: string;
  readonly listDirectory: (path: string) => Promise<SourceTreeResponse>;
  readonly onSelect: (entry: SourceLeafEntry) => void;
}): { readonly reasonText: typeof noPreviewReasonText } {
  let activeRow: HTMLButtonElement | null = null;

  const setActive = (row: HTMLButtonElement): void => {
    activeRow?.classList.remove("active");
    activeRow = row;
    activeRow.classList.add("active");
  };

  const buildEntry = (entry: SourceTreeEntry, depth: number): HTMLDivElement => {
    const wrapper = document.createElement("div");
    wrapper.className = "tree-node";
    const row = document.createElement("button");
    row.type = "button";
    const unavailable = entry.kind !== "directory" && !entry.preview.available;
    row.className = entry.kind === "directory"
      ? "tree-row tree-directory"
      : `tree-row tree-file${unavailable ? " no-preview" : ""}`;
    row.style.setProperty("--depth", String(depth));
    const marker = disclosure(false);
    if (entry.kind !== "directory") marker.classList.add("leaf");
    row.append(marker, nodeIcon(entry.kind));
    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = entry.name;
    row.append(name);
    if (entry.kind !== "directory") {
      const size = document.createElement("span");
      size.className = "tree-size";
      size.textContent = formatBytes(entry.size);
      row.append(size);
      if (!entry.preview.available) {
        row.title = noPreviewReasonText(entry.preview.reason);
      }
    }
    wrapper.append(row);

    if (entry.kind === "directory") {
      const children = document.createElement("div");
      children.className = "tree-children";
      children.hidden = true;
      wrapper.append(children);
      let loaded = false;
      let expanded = false;
      row.setAttribute("aria-expanded", "false");
      row.addEventListener("click", async () => {
        expanded = !expanded;
        children.hidden = !expanded;
        marker.classList.toggle("open", expanded);
        row.setAttribute("aria-expanded", String(expanded));
        if (!expanded || loaded) return;
        loaded = true;
        children.append(loadingRow("读取目录…"));
        try {
          const response = await listDirectory(entry.path);
          const fragment = document.createDocumentFragment();
          for (const child of response.entries) {
            fragment.append(buildEntry(child, depth + 1));
          }
          children.replaceChildren(
            response.entries.length ? fragment : loadingRow("空目录")
          );
        } catch (error: unknown) {
          loaded = false;
          const detail = error instanceof Error ? error.message : String(error);
          const message = loadingRow(`目录读取失败：${detail}`);
          message.classList.add("error");
          children.replaceChildren(message);
        }
      });
    } else {
      row.addEventListener("click", () => {
        setActive(row);
        onSelect(entry);
      });
    }
    return wrapper;
  };

  const rootEntry: SourceDirectoryEntry = { name: project, path: "", kind: "directory" };
  const root = buildEntry(rootEntry, 0);
  container.replaceChildren(root);
  root.querySelector<HTMLButtonElement>(".tree-row")?.click();
  return { reasonText: noPreviewReasonText };
}

function parentIndexes(rows: readonly DumpStructureRow[]): number[] {
  const parents = new Array(rows.length).fill(-1);
  const stack: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    while (stack.length && rows[stack.at(-1)!]!.depth >= rows[index]!.depth) {
      stack.pop();
    }
    parents[index] = stack.at(-1) ?? -1;
    stack.push(index);
  }
  return parents;
}

export function createDumpTree({
  container,
  rows,
  onSelect
}: {
  readonly container: HTMLElement;
  readonly rows: readonly DumpStructureRow[];
  readonly onSelect: (row: DumpStructureRow) => void;
}): { readonly selectLine: (line: number) => void } {
  const parents = parentIndexes(rows);
  const hasChildren = rows.map((row, index) =>
    index + 1 < rows.length && rows[index + 1].depth > row.depth
  );
  const collapsed = new Set(
    rows.flatMap((row, index) => hasChildren[index] && row.depth >= 1 ? [index] : [])
  );
  const elements: HTMLButtonElement[] = [];
  let active: HTMLButtonElement | null = null;
  const fragment = document.createDocumentFragment();

  const hiddenByAncestor = (index: number): boolean => {
    let parent = parents[index];
    while (parent !== -1) {
      if (collapsed.has(parent)) return true;
      parent = parents[parent];
    }
    return false;
  };
  const refreshVisibility = (): void => {
    elements.forEach((element, index) => {
      element.hidden = hiddenByAncestor(index);
      element.querySelector<HTMLElement>(".disclosure")?.classList.toggle(
        "open",
        hasChildren[index] && !collapsed.has(index)
      );
    });
  };

  rows.forEach((item, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-row dump-structure-row";
    row.style.setProperty("--depth", String(item.depth));
    row.dataset.line = String(item.line);
    row.title = item.label;
    if (hasChildren[index]) row.setAttribute("aria-expanded", String(!collapsed.has(index)));
    const toggle = document.createElement("span");
    toggle.className = `tree-toggle${hasChildren[index] ? "" : " leaf"}`;
    toggle.append(disclosure(!collapsed.has(index)));
    const select = document.createElement("span");
    select.className = "tree-select";
    select.append(nodeIcon(item.anchor ? "evidence" : "entity"));
    const label = document.createElement("span");
    label.className = "tree-name";
    label.textContent = item.label;
    select.append(label);
    if (item.anchor) {
      const badge = document.createElement("span");
      badge.className = "anchor-badge";
      badge.textContent = "@";
      select.append(badge);
    }
    row.append(toggle, select);
    row.addEventListener("click", () => {
      if (hasChildren[index]) {
        if (collapsed.has(index)) collapsed.delete(index);
        else collapsed.add(index);
        row.setAttribute("aria-expanded", String(!collapsed.has(index)));
        refreshVisibility();
      }
      active?.classList.remove("active");
      active = row;
      active.classList.add("active");
      onSelect(item);
    });
    elements.push(row);
    fragment.append(row);
  });
  container.replaceChildren(fragment);
  refreshVisibility();

  return {
    selectLine(line) {
      const row = elements.find((element) => Number(element.dataset.line) === line);
      if (!row) return;
      active?.classList.remove("active");
      active = row;
      active.classList.add("active");
      row.scrollIntoView({ block: "nearest" });
    }
  };
}
