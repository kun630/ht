import type { NoPreviewReason } from "../contracts.js";

const NO_PREVIEW_TEXT: Readonly<Record<NoPreviewReason, string>> = {
  "too-large": "文件超过 500KB，不提供预览",
  "too-many-lines": "文件超过 5000 行，不提供预览",
  binary: "二进制文件，不提供预览",
  symlink: "符号链接不提供预览"
};

export function formatBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function noPreviewReasonText(reason: NoPreviewReason): string {
  return NO_PREVIEW_TEXT[reason];
}
