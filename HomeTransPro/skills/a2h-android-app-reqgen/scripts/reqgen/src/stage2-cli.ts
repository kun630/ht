import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runAgentStage2 } from "./agent-render/index.ts";

export { loadStage2Input } from "./stage2-input.ts";
export {
  loadStage2NameTraceabilityInput,
  type Stage2NameTraceabilityInput
} from "./stage2-name-trace-input.ts";
export { parseAgentArguments, runAgentStage2 } from "./agent-render/index.ts";

export const STAGE2_USAGE = `PowerShell users: use cmd /c "npm run stage2 -- ..." to avoid npm/cli#3136.

Usage (default, --mode subagent):
  npm run stage2 -- --input <successful-run-directory> \\
    --project-root <android-project> [--output <directory>] \\
    [--per-area | --per-feature] \
    [--max-area-features 2] [--max-area-task-bytes 30720] \
    [--with-unreachable-area]

  By default, keeps small Areas as one unit and splits a large Area into
  Feature units when it has more than 2 Features or its generated task.md is
  larger than 30720 UTF-8 bytes. --per-area/--per-feature force one mode.
  Writes rendering/<unit>/{task.md,expected.json} and a mixed manifest — it
  does NOT spawn any backend. Turning each entry into rendering/<unit>/output.json
  is done by dispatching the *Agent* tool outside this process; see
   skills/a2h-android-app-reqgen/references/subagent-render.md for the full protocol
  (self-check via scripts/reqgen-selfcheck.mjs, retry/skip/abort policy).

Usage (--mode shell):
  npm run stage2 -- --mode shell --input <successful-run-directory> \\
    --project-root <android-project> \\
    [--backend claude|opencode] [--agent-name reqgen-renderer] \\
    [--ai-command <executable>] [--concurrency 8] \\
    [--max-retries 5] [--backoff-ms 5000] [--output <directory> | --resume <directory>] \\
    [--per-feature] [--with-unreachable-area]

  Renders REQ prose by spawning a backend (claude, opencode, or --ai-command)
  per unit, then writes BOTH req.md (markdown) and per-area req-{idx}.txt
  (plain text, no markdown, beginning with the same Area access path as req.md)
  into the output directory. --backend defaults to
  "claude" (the \`claude\` CLI's own -p/--print headless mode, dispatched with
  --agent <agent-name> so it picks up the same *Agent* config the default subagent 
  mode uses). The default output directory is <input>/generation.

  All backends use the unified protocol (task.md + self-check/finalize
  via reqgen-selfcheck.mjs); the parent process only polls output.json for
  finalized:true. Use --mode shell-legacy for the old inline-prompt path
  where this process does its own validation.

  --per-feature           force one session per Feature.
  --per-area              force one session per Area; disable automatic split.
  --max-area-features N   auto mode Feature-count limit (default 2).
  --max-area-task-bytes N auto mode task.md UTF-8 byte limit (default 30720).
  --with-unreachable-area keep Areas judged unreachable in output (sunk
                          after every reachable Area) instead of dropping
                          them. In per-feature mode the judgment falls back
                          to static analysis (canonicalPath.status).
  --resume <directory>    resume --mode shell from an existing output directory;
                          finalized units are reused and unfinished units rerun.

Usage (--mode shell-legacy):
  npm run stage2 -- --mode shell-legacy --input <successful-run-directory> \\
    --project-root <android-project> \\
    [--backend claude|opencode] [--agent-name reqgen-renderer] \\
    [--ai-command <executable>] [--concurrency 8] \\
    [--max-retries 5] [--backoff-ms 5000] [--output <directory>] \\
    [--per-feature] [--with-unreachable-area]

  Pre-normalize shell interaction: ALL backends use the inline-prompt path — 
  the full prompt is passed on stdin, JSON is parsed from stdout, and validation/retry
  is done by this process. Unlike --mode shell (which uses task.md + self-check/finalize),
  this mode does NOT delegate validation to the subprocess. Same output as
  unified self-check protocol is not available in the target environment.

Usage (either mode):
  npm run stage2 -- --input <run-directory> --snapshot \\
    [--output <directory>] [--per-area | --per-feature] [--with-unreachable-area]

  --snapshot merges already-persisted rendering results offline into both
  a timestamped req-<timestamp>.md and per-area req-{idx}.txt files, without
  contacting any backend. By default it follows render-manifest.json, so a
  mixed Area/Feature run is still merged deterministically by Area.

  When --output is explicitly set (all modes except --snapshot), the target
  directory must be empty or non-existent. Use --resume <directory> with
  --mode shell to continue an interrupted run; finalized output.json files
  are reused and the remaining units are rendered. --snapshot is exempt
  because it must read existing output.json. Default paths are never guarded.
`;

export interface Stage2CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIo: Stage2CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

export async function runStage2Cli(
  argv: readonly string[],
  io: Stage2CliIo = defaultIo
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(STAGE2_USAGE);
    return 0;
  }
  return runAgentStage2(argv, io);
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  process.exitCode = await runStage2Cli(process.argv.slice(2));
}
