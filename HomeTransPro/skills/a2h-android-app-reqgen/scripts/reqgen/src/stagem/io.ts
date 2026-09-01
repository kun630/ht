import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  StageMSourceFileFingerprint,
  StageMSourceLanguage
} from "./contracts.ts";

const ignoredDirectories = new Set([
  ".homegraph",
  ".git",
  ".gradle",
  ".idea",
  ".kotlin",
  "androidTest",
  "build",
  "node_modules",
  "test"
]);

export interface StageMSourceFile extends StageMSourceFileFingerprint {
  readonly source: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function agentSourceLanguageFor(path: string): StageMSourceLanguage | undefined {
  if (path === "pages.json") return "json";
  if (path.endsWith(".vue")) return "vue";
  if (path.endsWith(".js")) return "javascript";
  if (path.endsWith(".ts")) return "typescript";
  return undefined;
}

function androidLanguageFor(path: string): StageMSourceLanguage | undefined {
  if (path.endsWith(".kt")) return "kotlin";
  if (path.endsWith(".java")) return "java";
  if (
    path.endsWith(".xml") &&
    /(?:^|\/)res\/(?:layout|menu|navigation|values|xml)(?:-[^/]+)?\//u.test(path)
  ) return "xml";
  return undefined;
}

function languageFor(path: string): StageMSourceLanguage | undefined {
  return androidLanguageFor(path) ?? agentSourceLanguageFor(path);
}

export async function collectStageMSourceFiles(
  sourceRoot: string
): Promise<readonly StageMSourceFile[]> {
  const root = resolve(sourceRoot);
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        const projectPath = relative(root, path).split(sep).join("/");
        if (languageFor(projectPath)) paths.push(projectPath);
      }
    }
  };
  await visit(root);
  const result: StageMSourceFile[] = [];
  for (const path of paths.sort((left, right) => left.localeCompare(right, "en"))) {
    const source = await readFile(join(root, ...path.split("/")), "utf8");
    const language = languageFor(path);
    if (!language) continue;
    result.push({ path, language, sha256: sha256(source), source });
  }
  return result;
}

export function storedRelativePath(runDirectory: string, target: string): string {
  const value = relative(resolve(runDirectory), resolve(target)).split(sep).join("/");
  if (value.length === 0 || isAbsolute(value)) {
    throw new Error(`Cannot store run-relative path for ${target}`);
  }
  return value;
}

export function resolveStoredPath(runDirectory: string, storedPath: string): string {
  if (storedPath.trim().length === 0 || isAbsolute(storedPath)) {
    throw new Error(`StageM manifest path must be relative: ${storedPath}`);
  }
  return resolve(runDirectory, ...storedPath.replaceAll("\\", "/").split("/"));
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx"
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeTextFile(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, value.endsWith("\n") ? value : `${value}\n`, {
      encoding: "utf8",
      flag: "wx"
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function readJsonFile(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON file ${path}`, { cause: error });
  }
}
