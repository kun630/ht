import type { SourceAnchor } from "../contracts.js";

interface HandoffContext {
  readonly selectedSourcePath: string | null;
  readonly anchor: SourceAnchor | null;
}

export function setupProjectExplorerHandoff({
  form,
  input,
  getContext,
  notify
}: {
  readonly form: HTMLFormElement;
  readonly input: HTMLInputElement;
  readonly getContext: () => HandoffContext;
  readonly notify: (message: string) => void;
}): void {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const context = getContext();
    if (!context.selectedSourcePath) {
      notify("请先选择一个源码文件");
      return;
    }
    const question = input.value.trim();
    const handoff = [
      `文件：${context.selectedSourcePath}`,
      context.anchor?.path === context.selectedSourcePath
        ? `Anchor：${context.anchor.startLine}-${context.anchor.endLine}`
        : "",
      question ? `问题：${question}` : ""
    ].filter(Boolean).join("\n");
    try {
      await navigator.clipboard.writeText(handoff);
    } catch {
      // Clipboard access is optional; the explicit URL handoff still works.
    }
    let base = "http://127.0.0.1:5173/";
    try {
      base = localStorage.getItem("project-explorer-url") || base;
    } catch {
      // Keep the local default when storage is unavailable.
    }
    try {
      const url = new URL(base);
      url.searchParams.set("path", context.selectedSourcePath);
      if (question) url.searchParams.set("question", question);
      window.open(url, "_blank", "noopener,noreferrer");
      notify("已打开 ProjectExplorer，并复制当前文件上下文");
    } catch {
      notify("ProjectExplorer 地址无效，请检查 project-explorer-url");
    }
  });
}
