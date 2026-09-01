import type { Stats } from "node:fs";
import {
  lstat,
  readdir,
  readFile as readFileBytes,
  realpath
} from "node:fs/promises";
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
  win32
} from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";

import type {
  NoPreviewReason,
  PreviewAvailability,
  SourceFilePreview,
  SourceTreeEntry
} from "./contracts.js";

export const MAX_PREVIEW_BYTES = 500_000;
export const MAX_PREVIEW_LINES = 5_000;

export type {
  NoPreviewReason,
  PreviewAvailability,
  SourceDirectoryEntry,
  SourceFileEntry,
  SourceFilePreview,
  SourceSymlinkEntry,
  SourceTreeEntry
} from "./contracts.js";

export interface SourceProject {
  readonly rootName: string;
  readonly listDirectory: (path?: string) => Promise<readonly SourceTreeEntry[]>;
  readonly readFile: (path: string) => Promise<SourceFilePreview>;
}

export type SourceProjectErrorCode =
  | "invalid-path"
  | "not-found"
  | "not-directory"
  | "not-file"
  | "no-preview";

export class SourceProjectError extends Error {
  readonly code: SourceProjectErrorCode;
  readonly reason?: NoPreviewReason;

  constructor(
    code: SourceProjectErrorCode,
    message: string,
    reason?: NoPreviewReason
  ) {
    super(message);
    this.name = "SourceProjectError";
    this.code = code;
    this.reason = reason;
  }
}

const BINARY_EXTENSIONS = new Set([
  ".7z", ".aab", ".apk", ".avi", ".bin", ".bmp", ".class", ".dex",
  ".dll", ".dylib", ".eot", ".exe", ".gif", ".gz", ".ico", ".jar",
  ".jpeg", ".jpg", ".keystore", ".mp3", ".mp4", ".ogg", ".otf",
  ".pdf", ".png", ".so", ".tar", ".ttf", ".wav", ".webm", ".webp",
  ".woff", ".woff2", ".zip"
]);

const sourcePathInputSchema = z.string().max(4_096);

interface CachedPreview {
  readonly fingerprint: string;
  readonly preview: PreviewAvailability;
}

interface PreviewInspection {
  readonly preview: PreviewAvailability;
  readonly content?: string;
}

function normalizedRelativePath(input: string): string {
  const parsed = sourcePathInputSchema.safeParse(input);
  if (!parsed.success || input.includes("\0") || isAbsolute(input) || win32.isAbsolute(input)) {
    throw new SourceProjectError("invalid-path", "Source path must be relative");
  }
  const segments = input.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new SourceProjectError("invalid-path", "Source path leaves the project root");
  }
  return segments.filter((segment) => segment.length > 0 && segment !== ".").join("/");
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function sourceLineCount(text: string): number {
  if (text.length === 0) return 0;
  const separators = text.match(/\r\n|\r|\n/gu)?.length ?? 0;
  return separators + (/\r\n$|[\r\n]$/u.test(text) ? 0 : 1);
}

function decodeText(buffer: Buffer): string | undefined {
  for (const byte of buffer) {
    if (
      byte === 0 ||
      byte < 0x09 ||
      (byte > 0x0d && byte < 0x20)
    ) {
      return undefined;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return undefined;
  }
}

async function readDecodedText(path: string): Promise<string | undefined> {
  return decodeText(await readFileBytes(path));
}

function noPreview(reason: NoPreviewReason): PreviewAvailability {
  return { available: false, reason };
}

async function mapLimited<T, R>(
  values: readonly T[],
  limit: number,
  operation: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await operation(values[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, worker)
  );
  return results;
}

function notFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function createSourceProject(root: string): Promise<SourceProject> {
  let sourceRoot: string;
  try {
    sourceRoot = await realpath(resolve(root));
  } catch (error) {
    throw new SourceProjectError(
      "not-found",
      `Source project root does not exist: ${resolve(root)}`
    );
  }
  const rootInfo = await lstat(sourceRoot);
  if (!rootInfo.isDirectory()) {
    throw new SourceProjectError("not-directory", "Source project root is not a directory");
  }

  const previewCache = new Map<string, CachedPreview>();

  const candidatePath = (input: string): { readonly path: string; readonly relativePath: string } => {
    const relativePath = normalizedRelativePath(input);
    const candidate = resolve(sourceRoot, ...relativePath.split("/").filter(Boolean));
    if (!isWithin(sourceRoot, candidate)) {
      throw new SourceProjectError("invalid-path", "Source path leaves the project root");
    }
    return { path: candidate, relativePath };
  };

  const existingPath = async (input: string): Promise<{
    readonly path: string;
    readonly relativePath: string;
    readonly info: Stats;
  }> => {
    const candidate = candidatePath(input);
    let info: Stats;
    try {
      info = await lstat(candidate.path);
    } catch (error) {
      if (notFound(error)) {
        throw new SourceProjectError("not-found", `Source path does not exist: ${candidate.relativePath}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new SourceProjectError("no-preview", "Symbolic links are not previewed", "symlink");
    }
    const resolved = await realpath(candidate.path);
    if (!isWithin(sourceRoot, resolved)) {
      throw new SourceProjectError("invalid-path", "Resolved source path leaves the project root");
    }
    return { ...candidate, path: resolved, info };
  };

  const inspectPreview = async (
    absolutePath: string,
    info: Stats
  ): Promise<PreviewInspection> => {
    const fingerprint = `${info.size}:${info.mtimeMs}`;
    const cached = previewCache.get(absolutePath);
    if (cached?.fingerprint === fingerprint) return { preview: cached.preview };

    let preview: PreviewAvailability;
    let content: string | undefined;
    if (info.size > MAX_PREVIEW_BYTES) {
      preview = noPreview("too-large");
    } else if (BINARY_EXTENSIONS.has(extname(absolutePath).toLowerCase())) {
      preview = noPreview("binary");
    } else {
      content = await readDecodedText(absolutePath);
      if (content === undefined) {
        preview = noPreview("binary");
      } else {
        const lineCount = sourceLineCount(content);
        preview = lineCount > MAX_PREVIEW_LINES
          ? noPreview("too-many-lines")
          : { available: true, lineCount };
      }
    }
    previewCache.set(absolutePath, { fingerprint, preview });
    return { preview, ...(content !== undefined ? { content } : {}) };
  };

  const listDirectory = async (input = ""): Promise<readonly SourceTreeEntry[]> => {
    const directory = await existingPath(input);
    if (!directory.info.isDirectory()) {
      throw new SourceProjectError("not-directory", "Source path is not a directory");
    }
    const entries = await readdir(directory.path, { withFileTypes: true });
    const inspected = await mapLimited(entries, 12, async (entry): Promise<SourceTreeEntry> => {
      const relativePath = directory.relativePath
        ? `${directory.relativePath}/${entry.name}`
        : entry.name;
      const absolutePath = resolve(directory.path, entry.name);
      if (entry.isDirectory()) {
        return { name: entry.name, path: relativePath, kind: "directory" };
      }
      const info = await lstat(absolutePath);
      if (!entry.isFile() || info.isSymbolicLink()) {
        return {
          name: entry.name,
          path: relativePath,
          kind: "symlink",
          size: info.size,
          preview: { available: false, reason: "symlink" }
        };
      }
      return {
        name: entry.name,
        path: relativePath,
        kind: "file",
        size: info.size,
        preview: (await inspectPreview(absolutePath, info)).preview
      };
    });
    return inspected.sort((left, right) => {
      const leftDirectory = left.kind === "directory" ? 0 : 1;
      const rightDirectory = right.kind === "directory" ? 0 : 1;
      return leftDirectory - rightDirectory ||
        left.name.localeCompare(right.name, "en", { numeric: true, sensitivity: "base" });
    });
  };

  const readFile = async (input: string): Promise<SourceFilePreview> => {
    const file = await existingPath(input);
    if (!file.info.isFile()) {
      throw new SourceProjectError("not-file", "Source path is not a regular file");
    }
    const inspection = await inspectPreview(file.path, file.info);
    const { preview } = inspection;
    if (!preview.available) {
      throw new SourceProjectError(
        "no-preview",
        `Source file is unavailable for preview: ${preview.reason}`,
        preview.reason
      );
    }
    const content = inspection.content ?? await readDecodedText(file.path);
    if (content === undefined) {
      throw new SourceProjectError("no-preview", "Source file is binary", "binary");
    }
    return {
      path: file.relativePath,
      size: file.info.size,
      lineCount: preview.lineCount,
      content
    };
  };

  return {
    rootName: basename(sourceRoot),
    listDirectory,
    readFile
  };
}
