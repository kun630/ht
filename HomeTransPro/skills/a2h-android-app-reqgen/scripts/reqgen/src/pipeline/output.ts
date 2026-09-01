import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from "node:path";

import type {
  ArtifactKind,
  RunArtifact
} from "../contracts/index.ts";

function posixRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function assertChildPath(outputDirectory: string, filename: string): string {
  if (
    filename.length === 0 ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    basename(filename) !== filename
  ) {
    throw new Error(`Artifact filename must be a basename: ${filename}`);
  }
  const root = resolve(outputDirectory);
  const target = resolve(root, filename);
  if (dirname(target) !== root) {
    throw new Error(`Artifact escapes output directory: ${filename}`);
  }
  return target;
}

function assertPublishPath(outputDirectory: string, relativePath: string): string {
  const segments = relativePath.split("/");
  if (
    relativePath.length === 0 ||
    isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    segments.some((segment) =>
      segment.length === 0 || segment === "." || segment === ".."
    )
  ) {
    throw new Error(
      `Artifact publication path must be a normalized relative path: ${relativePath}`
    );
  }
  const root = resolve(outputDirectory);
  const target = resolve(root, ...segments);
  if (posixRelative(root, target) !== relativePath) {
    throw new Error(
      `Artifact publication path escapes output directory: ${relativePath}`
    );
  }
  return target;
}

function assertNonOverlappingPaths(paths: readonly string[]): void {
  const values = new Set(paths);
  for (const child of paths) {
    const segments = child.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const parent = segments.slice(0, index).join("/");
      if (values.has(parent)) {
        throw new Error(
          `Artifact publication paths must not overlap: ${parent}, ${child}`
        );
      }
    }
  }
}

async function assertNoSymlinkAncestors(
  outputDirectory: string,
  relativePath: string
): Promise<void> {
  const segments = relativePath.split("/").slice(0, -1);
  let current = resolve(outputDirectory);
  for (const segment of segments) {
    current = join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(
          `Artifact publication path has a symbolic-link ancestor: ${relativePath}`
        );
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
  }
}

export function serializeArtifact(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Write one complete artifact atomically. A failed process leaves at most a
 * hidden temporary file; it never exposes a truncated final JSON document.
 */
export async function writeJsonArtifact(
  outputDirectory: string,
  filename: string,
  kind: ArtifactKind,
  value: unknown
): Promise<RunArtifact> {
  const root = resolve(outputDirectory);
  const target = assertChildPath(root, filename);
  await mkdir(root, { recursive: true });
  const text = serializeArtifact(value);
  const temporary = join(
    root,
    `.${filename}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    await writeFile(temporary, text, {
      encoding: "utf8",
      flag: "wx"
    });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return {
    kind,
    relativePath: posixRelative(root, target),
    sha256: sha256Text(text)
  };
}

export async function writeTextArtifact(
  outputDirectory: string,
  filename: string,
  kind: ArtifactKind,
  text: string
): Promise<RunArtifact> {
  const root = resolve(outputDirectory);
  const target = assertChildPath(root, filename);
  await mkdir(root, { recursive: true });
  const normalized = text.endsWith("\n") ? text : `${text}\n`;
  const temporary = join(
    root,
    `.${filename}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    await writeFile(temporary, normalized, {
      encoding: "utf8",
      flag: "wx"
    });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return {
    kind,
    relativePath: posixRelative(root, target),
    sha256: sha256Text(normalized)
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Publish a validated set of artifact files or directories as one transaction.
 *
 * Artifacts are fully written in `stagingDirectory` before this function is
 * called. Existing artifacts are moved aside and restored if any rename
 * fails, so a caught publication error does not expose a mixture of runs.
 * Paths may be normalized run-relative children such as
 * `interaction/finalized.json`. The report file should be last: it is the
 * commit marker readers use to decide whether the run is publishable.
 */
export async function publishStagedArtifacts(
  stagingDirectory: string,
  outputDirectory: string,
  filenames: readonly string[],
  removeFilenames: readonly string[] = []
): Promise<void> {
  const staging = resolve(stagingDirectory);
  const output = resolve(outputDirectory);
  if (staging === output) {
    throw new Error("Artifact staging and output directories must differ");
  }
  const allFilenames = [...filenames, ...removeFilenames];
  const unique = new Set(allFilenames);
  if (unique.size !== allFilenames.length) {
    throw new Error("Artifact publication filenames must be unique");
  }
  allFilenames.forEach((filename) => assertPublishPath(output, filename));
  assertNonOverlappingPaths(allFilenames);
  for (const filename of allFilenames) {
    await assertNoSymlinkAncestors(output, filename);
  }

  await mkdir(output, { recursive: true });
  for (const filename of filenames) {
    const source = assertPublishPath(staging, filename);
    if (!await pathExists(source)) {
      throw new Error(`Staged artifact is missing: ${filename}`);
    }
  }

  const backup = await mkdtemp(join(output, ".reqgen-backup-"));
  const backedUp: string[] = [];
  const published: string[] = [];
  let backupCanBeRemoved = true;
  try {
    // A tombstone is part of the same rollback boundary. This is used by a
    // failed run to remove successful three-layer artifacts from an earlier
    // run in the same output directory.
    for (const filename of removeFilenames) {
      const target = assertPublishPath(output, filename);
      if (await pathExists(target)) {
        const saved = assertPublishPath(backup, filename);
        await mkdir(dirname(saved), { recursive: true });
        await rename(target, saved);
        backedUp.push(filename);
      }
    }
    for (const filename of filenames) {
      const target = assertPublishPath(output, filename);
      if (await pathExists(target)) {
        const saved = assertPublishPath(backup, filename);
        await mkdir(dirname(saved), { recursive: true });
        await rename(target, saved);
        backedUp.push(filename);
      }
      await mkdir(dirname(target), { recursive: true });
      await rename(assertPublishPath(staging, filename), target);
      published.push(filename);
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const filename of [...published].reverse()) {
      try {
        await rm(assertPublishPath(output, filename), {
          recursive: true,
          force: true
        });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    for (const filename of [...backedUp].reverse()) {
      const saved = assertPublishPath(backup, filename);
      try {
        if (await pathExists(saved)) {
          const target = assertPublishPath(output, filename);
          await mkdir(dirname(target), { recursive: true });
          await rename(saved, target);
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      // Keep the backup directory for recovery when rollback itself failed.
      backupCanBeRemoved = false;
      throw new AggregateError(
        [error, ...rollbackErrors],
        `Artifact publication failed and rollback left recoverable data in ${backup}`
      );
    }
    throw error;
  } finally {
    if (backupCanBeRemoved) {
      await rm(backup, { recursive: true, force: true });
    }
  }
}
