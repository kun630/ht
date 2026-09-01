#!/usr/bin/env node
// Report-only audit script for merged req.md — checks format and quote
// consistency, produces INFO/WARNING diagnostics.  Never gates: `ok` is
// always true.  The report is consumed by the fix agent (post-merge-fix.ts)
// and human reviewers; it is NOT used to block snapshot / merge.
//
// Deliberately independent of this repository's TypeScript build: zero npm
// dependencies, Node built-ins only. Bundled inside the skill so it travels
// with the skill wherever it's installed.
//
// Usage:
//   node reqgen-audit.mjs <reqMdPath> <inputDir>
//
//   reqMdPath  — path to the merged req.md to audit
//   inputDir   — finalized StageM output directory (contains req-model.json)
//
// Exit codes:
//   0 — audit completed (check `ok` for pass/fail — always true in report mode)
//   2 — script error (bad arguments, unreadable files, unparsable JSON)

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

async function readJson(filePath, label) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    fail(`Cannot read ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${label} at ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Audit checks (report-only: INFO / WARNING, never ERROR)
// ---------------------------------------------------------------------------

function isTitleLine(line) {
  return line.startsWith("主界面");
}

function isAccessPathLine(line) {
  return line.startsWith("访问路径：") || line.startsWith("访问路径:");
}

/** Full-width Chinese double-quote characters. */
const LQ = "“"; // "
const RQ = "”"; // "

/** @typedef {{ line: number, text: string, problem: string, level: "info"|"warning" }} Issue */

// Keep each issue compact: the varying facts stay on the issue, while the
// detailed remediation for a rule is defined once in the report.  This is the
// same minimalization used by Dump and reqgen-selfcheck.
const SUGGESTIONS = {
  "empty-title-segment":
    "补全或删除空标题分段，使页面名称、控件名称和后续页面/控件名称之间都形成有效路径；保留“主界面 - ...”的既定结构，不要用额外分隔符掩盖缺失名称。",
  "half-width-quotes":
    "将标题或访问路径中的成对半角双引号替换为全角中文引号“...”并保持成对；只调整引号样式，不改动被引用的页面、控件或路径文案。"
};

/**
 * 分段格式疑似不符合规范（不报告 segments < 3）。
 * - 空分段（连续的 " -  - " 或末尾空段）→ WARNING
 */
function auditSegmentFormat(lines) {
  /** @type {Issue[]} */
  const issues = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isTitleLine(line)) continue;

    const parts = line.split(" - ");
    // Empty segment: "主界面 -  - X" or "主界面 - X - "
    if (parts.some((p) => p.trim().length === 0)) {
      issues.push({
        line: i + 1,
        text: line.slice(0, 120),
        problem: "empty-title-segment",
        level: "warning"
      });
    }
  }
  return issues;
}

/**
 * 中英文引号疑似不符合规范。
 * - 标题/访问路径中用了半角双引号 "..." 而非全角 “...” → INFO
 */
function auditQuotes(lines) {
  /** @type {Issue[]} */
  const issues = [];
  const HALF_QUOTED = /"([^"]+)"/gu;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isTitleLine(line) && !isAccessPathLine(line)) continue;

    const halfMatches = [...line.matchAll(HALF_QUOTED)];
    if (halfMatches.length > 0) {
      issues.push({
        line: i + 1,
        text: line.slice(0, 120),
        problem: "half-width-quotes",
        level: "info"
      });
    }
  }
  return issues;
}

function auditFormat(mdText) {
  const lines = mdText.split("\n");
  return [
    ...auditSegmentFormat(lines),
    ...auditQuotes(lines)
  ];
}

function explainReport(issues) {
  const suggestions = {};
  const grouped = {
    error: [],
    warning: [],
    info: []
  };
  for (const issue of issues) {
    const key = issue.problem;
    suggestions[key] ??= SUGGESTIONS[key] ??
      "根据 issue.problem 修正对应格式，并保持原文语义与统一输出格式不变。";
    const { level, ...varyingFields } = issue;
    (grouped[level] ??= []).push(varyingFields);
  }
  return {
    issues: grouped,
    suggestions,
    format: {
      issue: "issues 按 error > warning > info 聚合；每个级别数组中的条目只保留逐行变化的 {line, text, problem}；",
      suggestion: "problem 同时是 suggestions 的规则键，同一问题类型的详细建议只定义一次；",
      explanation: "先按级别判断优先级，再按 line/text 定位原文，最后用 problem 查找 suggestions[problem]；级别和建议都不在每条 issue 中重复展开。"
    }
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const [, , reqMdPath, inputDir] = process.argv;
  if (!reqMdPath || !inputDir) {
    fail(
      "Usage: node reqgen-audit.mjs <reqMdPath> <inputDir>\n" +
      "\n" +
      "  reqMdPath — path to the merged req.md to audit\n" +
      "  inputDir  — finalized StageM output directory (contains req-model.json)"
    );
  }

  // Verify req.md exists
  if (!(await fileExists(reqMdPath))) {
    fail(`req.md not found at ${reqMdPath}`);
  }

  // Load inputs
  const reqModel = await readJson(
    path.join(inputDir, "req-model.json"),
    "req-model.json"
  );

  const mdText = await readFile(reqMdPath, "utf8");
  const lines = mdText.split("\n");

  // Audit: only basic format checks (quote checks were removed — they are a
  // prompt-level concern, not something to audit or gate on).
  const formatIssues = auditFormat(mdText);
  const totalFeatures = (reqModel.areas ?? []).reduce(
    (sum, area) => sum + (area.features ?? []).length, 0
  );

  const titleLines = lines.filter(l => isTitleLine(l)).length;

  const infoCount = formatIssues.filter((i) => i.level === "info").length;
  const warningCount = formatIssues.filter((i) => i.level === "warning").length;

  const report = {
    ok: true,
    summary: {
      totalLines: lines.length,
      titleLines,
      totalFeatures,
      issues: formatIssues.length,
      info: infoCount,
      warning: warningCount
    },
    ...explainReport(formatIssues)
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

await main();
