// Post-merge audit and fix for stage2 shell / shell-legacy modes.
//
// After all rendering units complete and req.md + req-{idx}.txt are written,
// this module:
//   1. Runs the deterministic reqgen-audit.mjs script against req.md
//   2. For shell / shell-legacy modes, spawns a fix agent to address issues
//
// The fix agent handles both deterministic issues (quote consistency from the
// audit script) and judgment-based review from subagent-render.md section 4
// (format uniformity, awkward wording, terminology consistency).
//
// ## Sync strategy (req.md → req-{idx}.txt)
//
// The .txt files are merged independently from output.json (the per-unit
// agent-rendered data).  When the fix agent edits req.md directly, the .txt
// files fall out of sync.  We address this by writing the fix prompt so the
// agent MUST also read and edit each req-{idx}.txt file, applying the same
// corrections.  This is manual but the agent is capable of matching sections
// by title/content.
//
// A future improvement could be a programmatic re-merge from output.json after
// deterministic quote fixes, but that requires the fixes to be applied at the
// output.json layer rather than the merged-text layer.

import { appendFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { spawnAsync } from "./backend.ts";
import type { AgentCliIo, LaunchMode } from "./types.ts";

/** Full-width Chinese double-quote characters used in the prompt — assigned
 * to variables so the source file never has raw curly quotes that could get
 * corrupted by encoding conversion. */
const LQ = '“'; // left double quotation mark "
const RQ = '”'; // right double quotation mark "

function auditScriptPath(): string {
  return resolve(
    dirname(fileURLToPath(import.meta.url)), "..", "..", "..",
    "reqgen-audit.mjs"
  );
}

/** Build the fix-agent prompt.  Includes the audit report path and paths to
 * all files the agent needs to read and edit. */
function buildFixPrompt(
  reqMdPath: string,
  outputDir: string,
  auditReportPath: string
): string {
  return [
    'You are a requirements-document auditor. Review and fix the merged req.md.',
    '',
    '## Audit Report',
    `An automated audit script ran against the merged output. Read the report at: ${auditReportPath}`,
    '',
    '## Steps',
    '',
    `1. Read the audit report at ${auditReportPath}`,
    `2. Read the full ${reqMdPath}`,
    '3. Fix all issues found in the audit report (quote formatting, etc.)',
    '4. Also check:',
    `   - Title format consistency (${LQ}Main - ... - ...${RQ} pattern, UI text wrapped in full-width ${LQ}${RQ} quotes)`,
    '   - Consistent enumeration format',
    '   - Awkward or contradictory wording',
    '   - Consistent terminology across different areas',
    `5. Edit ${reqMdPath} to apply fixes`,
    `6. Read all req-{idx}.txt files in ${outputDir}`,
    '7. Apply the same fixes to the corresponding .txt files to keep them in sync with req.md',
    '8. Verify every req-{idx}.txt starts with the exact 访问路径： line used by the same Area in req.md',
    '',
    'Report what you changed when done.'
  ].join('\n');
}

/** Run the deterministic audit script, print a summary to stderr, and for
 * shell / shell-legacy modes, spawn a fix agent to address the issues.
 *
 * In subagent mode this is a no-op — the main Agent handles the equivalent
 * review per subagent-render.md section 4. */
export async function runPostMergeAudit(
  reqMdPath: string,
  inputDir: string,
  outputDir: string,
  mode: LaunchMode,
  io: AgentCliIo
): Promise<void> {
  const startTime = Date.now();

  // 1. Run deterministic audit
  const script = auditScriptPath();
  const auditResult = await spawnAsync(
    'node', [script, reqMdPath, inputDir],
    { cwd: outputDir, shell: process.platform === 'win32' }
  );

  let auditOk = true;
  let auditJson: Record<string, unknown> | undefined;
  try {
    auditJson = JSON.parse(auditResult.stdout) as Record<string, unknown>;
    auditOk = auditJson.ok === true;
  } catch {
    io.stderr('  ⚠ audit script output could not be parsed\n');
    return;
  }

  const summary = auditJson.summary as Record<string, number> | undefined;
  const issueCount = summary?.issues ?? 0;
  io.stderr(`\n--- req.md audit: ${auditOk ? '✅ passed' : `⚠ ${issueCount} issues`} ---\n`);
  if (!auditOk && issueCount > 0) {
    io.stderr(`  format: ${summary?.formatIssues ?? 0}\n`);
  }

  // 2. subagent mode: main agent handles the review (subagent-render.md §4)
  //    shell / shell-legacy: spawn fix agent
  if (mode !== 'subagent') {
    const auditReportPath = join(outputDir, 'audit-report.json');
    await writeFile(auditReportPath, JSON.stringify(auditJson, null, 2), 'utf8');

    const fixPrompt = buildFixPrompt(reqMdPath, outputDir, auditReportPath);

    io.stderr('Spawning fix agent…\n');
    const fixResult = await spawnAsync(
      'claude', ['-p', '--permission-mode', 'bypassPermissions', fixPrompt],
      { cwd: outputDir, shell: process.platform === 'win32' }
    );

    if (fixResult.status === 0) {
      io.stderr('Fix agent completed.\n');
    } else {
      io.stderr(`⚠ Fix agent exited abnormally (${fixResult.status ?? 'signal'}): ${fixResult.stderr.slice(0, 200)}\n`);
    }
  }

  // Write overview event after audit + optional fix agent complete
  const statusPath = join(outputDir, "rendering", "status.ndjson");
  await appendFile(
    statusPath,
    `${JSON.stringify({
      timestamp: Date.now(),
      phase: "overview",
      kind: "overview",
      status: auditOk ? "ok" : (issueCount > 0 ? "issues" : "error"),
      attempt: 1,
      durationMs: Date.now() - startTime,
      issues: issueCount,
      unquotedUiText: summary?.unquotedUiText ?? 0,
      quotedCodeIdent: summary?.quotedCodeIdent ?? 0,
      formatIssues: summary?.formatIssues ?? 0
    })}\n`,
    "utf8"
  );
}
