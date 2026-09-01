import { readdir } from "node:fs/promises";

/**
 * Fail-fast guard: when --output is explicitly provided, refuse to write into
 * a directory that already contains results — this prevents accidentally
 * overwriting a previous run's output.  The check only applies when the user
 * explicitly sets --output; auto-generated default paths are never guarded
 * because they already include a unique run-id timestamp.
 *
 * Snapshot mode (stage2 --snapshot) is exempt: it must be able to read
 * existing output.json files from a prior rendering pass.
 */
export class OutputDirectoryNotEmptyError extends Error {
  constructor(outputDir: string) {
    super(
      `Output directory is not empty: ${outputDir}\n` +
      `Refusing to overwrite existing results.  Either:\n` +
      `  - Choose a different --output path, or\n` +
      `  - Delete / clear the directory first, then re-run.`
    );
    this.name = "OutputDirectoryNotEmptyError";
  }
}

/**
 * Throws {@link OutputDirectoryNotEmptyError} if `outputDir` exists and
 * contains at least one entry (file or subdirectory).  Does nothing when the
 * directory does not exist yet or is empty.
 */
export async function ensureOutputDirectoryEmpty(
  outputDir: string
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(outputDir);
  } catch (error) {
    // Directory doesn't exist — that's fine, it'll be created downstream.
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  if (entries.length > 0) {
    throw new OutputDirectoryNotEmptyError(outputDir);
  }
}
