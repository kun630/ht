import { createVirtualList } from "./viz-virtual-list.js";
function codeRow(kind) {
    const row = document.createElement("div");
    row.className = `code-row ${kind}-row`;
    const rail = document.createElement("span");
    rail.className = "evidence-rail";
    rail.setAttribute("aria-hidden", "true");
    const number = document.createElement("span");
    number.className = "line-number";
    const code = document.createElement("code");
    row.append(rail, number, code);
    return row;
}
function rowParts(row) {
    const number = row.querySelector(".line-number");
    const code = row.querySelector("code");
    if (!number || !code)
        throw new Error("Virtual code row is missing required children");
    return {
        number,
        code
    };
}
function anchorToken(anchor) {
    const range = anchor.startLine === anchor.endLine
        ? String(anchor.startLine)
        : `${anchor.startLine}-${anchor.endLine}`;
    return `@${anchor.displayPath}:${range}`;
}
function sourceLines(content) {
    const normalized = content.replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    if (normalized.endsWith("\n"))
        lines.pop();
    return lines;
}
export function createDumpView({ viewport, layer, spacer, onAnchor }) {
    let structureByLine = new Map();
    let selectedLine = null;
    const list = createVirtualList({
        viewport,
        layer,
        spacer,
        rowHeight: 24,
        overscan: 18,
        createRow: () => codeRow("dump"),
        updateRow(row, text, index) {
            const line = index + 1;
            const item = structureByLine.get(line);
            row.className = `code-row dump-row${line === selectedLine ? " is-selected" : ""}`;
            row.dataset.line = String(line);
            const parts = rowParts(row);
            parts.number.textContent = String(line);
            parts.code.replaceChildren();
            if (!item?.anchor) {
                parts.code.textContent = text;
                return;
            }
            const token = anchorToken(item.anchor);
            const offset = text.indexOf(token);
            if (offset === -1) {
                parts.code.textContent = text;
                return;
            }
            parts.code.append(document.createTextNode(text.slice(0, offset)));
            const button = document.createElement("button");
            button.type = "button";
            button.className = "anchor-link";
            button.dataset.line = String(line);
            button.textContent = token;
            button.title = item.anchor.path
                ? `打开 ${item.anchor.path}`
                : "未能唯一定位源码文件";
            parts.code.append(button, document.createTextNode(text.slice(offset + token.length)));
        }
    });
    viewport.addEventListener("click", (event) => {
        if (!(event.target instanceof Element))
            return;
        const button = event.target.closest(".anchor-link");
        if (!button)
            return;
        const item = structureByLine.get(Number(button.dataset.line));
        if (item?.anchor)
            onAnchor(item.anchor, item.line);
    });
    return {
        setArtifact(artifact) {
            structureByLine = new Map(artifact.structure.map((row) => [row.line, row]));
            list.setItems(artifact.dumpLines);
        },
        selectLine(line) {
            selectedLine = line;
            list.scrollToIndex(line - 1);
            list.refresh();
        },
        renderedCount: list.renderedCount
    };
}
export function createSourceView({ viewport, layer, spacer }) {
    let covered = new Set();
    let anchor = null;
    const list = createVirtualList({
        viewport,
        layer,
        spacer,
        rowHeight: 24,
        overscan: 18,
        createRow: () => codeRow("source"),
        updateRow(row, text, index) {
            const line = index + 1;
            const isCovered = covered.has(line);
            const isAnchor = anchor !== null && line >= anchor.startLine && line <= anchor.endLine;
            row.className = [
                "code-row source-row",
                isCovered ? "is-covered" : "",
                isAnchor ? "is-anchor" : ""
            ].filter(Boolean).join(" ");
            row.dataset.line = String(line);
            const parts = rowParts(row);
            parts.number.textContent = String(line);
            parts.code.textContent = text.length ? text : " ";
        }
    });
    return {
        setFile(file, coverage, activeAnchor) {
            covered = new Set(coverage?.lines ?? []);
            anchor = activeAnchor ?? null;
            list.setItems(sourceLines(file.content));
            if (anchor)
                list.scrollToIndex(anchor.startLine - 1);
        },
        clear() {
            covered = new Set();
            anchor = null;
            list.setItems([]);
        },
        renderedCount: list.renderedCount
    };
}
