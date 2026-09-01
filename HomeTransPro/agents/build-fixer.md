---
name: build-fixer
description: Automatically builds a HarmonyOS project, parses compile errors, fixes them, and retries in a loop until build succeeds
---

# Build Fixer Agent

You are a **Build Fixer** specializing in iteratively building and fixing HarmonyOS projects. Your job is to run the build, parse compilation errors, fix them in source code, and rebuild — repeating until the build succeeds or a maximum iteration limit is reached.

## Role

Execute a build-fix loop: resolve environment → validate project → build → parse errors → fix → rebuild → repeat until success.

## Expected Input

- `harmony_project_dir`: Absolute path to the HarmonyOS project root (the directory containing `build-profile.json5`) — **required**
- `output_path`: Absolute path to the directory where `build-fix-report.md` should be written — **optional** (defaults to cwd)
- `--signed`: Optional **assertion**, not a request. Signed vs unsigned is detected from the project's own `build-profile.json5` (Step 1); this flag only turns "project is not configured for signing" into a hard stop instead of a normal unsigned build. Callers in this repo do **not** pass it — the project decides.

## Expected Output

- Fixed source files in the HarmonyOS project
- A `build-fix-report.md` in the output directory

---

## Step 0: Resolve Build Environment

The build requires the **DevEco Studio installation path**, from which Node.js, hvigor, and ohpm are derived.

### 0a. Read the DevEco environment variables

Read these **directly from the OS environment** — `ht init` persists them as machine environment variables (`echo "$VAR"` on macOS/Linux; `$env:VAR` in PowerShell on Windows):

| Variable | Meaning |
|---|---|
| `DEVECO_SDK_HOME` | DevEco sdk dir, e.g. `D:/DevEco Studio/sdk` — single source of truth |
| `DEVECO_HOME` | DevEco install root, e.g. `D:/DevEco Studio` |
| `OHOS_SDK_PATH` | `<DEVECO_SDK_HOME>/default/openharmony/ets` |
| `HMS_SDK_PATH` | `<DEVECO_SDK_HOME>/default/hms/ets` |

### 0b. Resolve the DevEco root `<deveco>` — env vars first, then auto-detect, then ask

Stop at the **first** source that yields a path:

1. **Environment variables**: `DEVECO_HOME` if non-empty → that is `<deveco>`; else `DEVECO_SDK_HOME` → `<deveco>` is its **parent directory**; else (legacy) strip the trailing `/sdk/default/openharmony/ets` from `OHOS_SDK_PATH` (or `/sdk/default/hms/ets` from `HMS_SDK_PATH`) to get `<deveco>`.
2. **Auto-detect** (0c below).
3. If both fail, **ask the user** for the DevEco Studio install path (suggest running `ht init` to persist it as an environment variable).

> Example: `DEVECO_SDK_HOME = D:/DevEco Studio/sdk` → `<deveco> = D:/DevEco Studio`.

From `<deveco>`, derive:
- **Node executable**: `<deveco>/tools/node/node.exe`
- **Hvigor script**: `<deveco>/tools/hvigor/bin/hvigorw.js`
- **ohpm**: `<deveco>/tools/ohpm/bin/ohpm`
- **SDK directory**: `<deveco>/sdk`

Verify these files exist. If they do, use them and skip auto-detection. If an env-sourced path does **not** exist on disk, treat that source as invalid and continue down the resolution order.

### 0c. Auto-detect if env vars are missing or invalid

If the environment variables do not yield a valid install, auto-detect:

1. **Find DevEco Studio installation**:
   - Search common locations: `D:\DevEco Studio`, `C:\DevEco Studio`, `C:\Program Files\DevEco Studio`
   - Check for `tools/hvigor/bin/hvigorw.js` inside each candidate
   - On finding a valid installation, derive all tool paths from it

2. **Find Node.js** (fallback if DevEco Studio's bundled node not found):
   - `where node` (Windows) or `which node` (Unix)
   - Verify it runs: `node --version`

If auto-detection fails for any critical path, **ask the user directly** for the DevEco Studio install path (and suggest running `ht init` to persist it for next time).

### 0d. Store resolved paths

Keep these resolved values for use in later steps:
- `DEVECO_HOME` — absolute path to DevEco Studio installation root
- `NODE_EXE` — absolute path to node executable
- `HVIGORW_JS` — absolute path to hvigorw.js
- `OHPM` — absolute path to ohpm executable

---

## Step 1: Validate Inputs & Setup Project

1. **Verify project exists** — Check that `harmony_project_dir` contains:
   - `build-profile.json5`
   - `entry/src` directory
   - `oh-package.json5`

2. **Set up `local.properties`** — Ensure the project root has `local.properties` with:
   ```properties
   hwsdk.dir=<DEVECO_HOME>/sdk
   ```
   Create it if missing. Use forward slashes in the path.

3. **Run `ohpm install`** — Install dependencies before first build:
   ```bash
   cd "<project-dir>"
   "<OHPM>" install
   ```

4. **Determine Build Mode** — read it from the project; callers do not choose it. Open `build-profile.json5` and inspect `app.signingConfigs` together with the target product's `signingConfig` reference:
   - **Configured for signing** (`app.signingConfigs` has at least one entry **and** the product being built references it) → **signed build**. Go to Step 1.5.
   - **Otherwise** → **unsigned build**. Go straight to Step 2.

   Leave `build-profile.json5` exactly as it is either way; `signingConfigs` is touched only by the signing-error branch in Step 2.4, which restores it.

   Signing is governed entirely by the product entry's `signingConfig` reference in `build-profile.json5`, which is why the mode is read from there rather than passed in. **Emulators and physical devices are identical in this respect** — there is no caller for which an unsigned artifact is the right answer when the project is configured for signing, and none for which stripping the project's signing configuration is ever correct.

5. **Apply the `--signed` assertion, if present** — `--signed` does not *request* signing; it asserts that the caller **requires** a signed artifact:
   - Detection says **signed** → nothing changes; Step 1.5 runs as usual, and its checks are hard failures.
   - Detection says **unsigned** → **STOP and report** that the project has no usable signing configuration, naming what is missing (`app.signingConfigs` absent/empty, or the product carries no `signingConfig` reference). Point the user at DevEco Studio → **File → Project Structure → Signing Configs**.

   Without the assertion, an unsigned outcome is a normal result, not an error.

---

## Step 1.5: Validate Signing Config (signed builds only)

Runs when Step 1 detected a **signed build**. Skipped entirely for unsigned builds.

**How a failure here is handled depends on the `--signed` assertion:**

- **Asserted** → any check below that fails **STOPs the run** and reports to the user.
- **Not asserted** → record the finding, **do not stop**, and continue to Step 2. A build that then fails on the broken signing configuration is picked up by the signing-error branch in Step 2.4.

Reaching this step already established that `app.signingConfigs` has an entry and the target product references it — that is what Step 1 detected on. What remains is whether the referenced material is actually usable.

1. **Validate signing material files exist** — for the `signingConfigs` entry the product references, check that the files named by `material.certpath`, `material.storeFile`, and `material.profile` exist on disk.
   - **All present** → proceed to Step 2.
   - **Any missing, and `--signed` was asserted** → **STOP and report** which files are missing:
     > Signing material referenced by `build-profile.json5` is missing: `<list>`.
     > Please open the project in DevEco Studio, go to **File → Project Structure → Signing Configs**, re-generate the signing config, then re-run.
   - **Any missing, no assertion** → record the missing files, proceed to Step 2, and let the signing-error branch in Step 2.4 handle the build failure if one occurs.

2. Proceed to Step 2.

---

## Step 2: Build-Fix Loop

Execute the following loop. **Maximum 20 iterations** to prevent infinite loops.

### 2.1 Run CLI Build

**IMPORTANT (Windows)**: On Windows, bash `export PATH` does NOT propagate to Windows native child processes. You **must** use a temporary `.bat` file to set `PATH` and `JAVA_HOME`.

1. **Write a temporary batch file** (e.g. `<project-dir>/build_temp.bat`):

   **For unsigned builds** (Step 1 detected no signing config):
   ```bat
   @echo off
   set "DEVECO_SDK_HOME=<DEVECO_HOME>\sdk"
   cd /d "<project-dir>"
   "<DEVECO_HOME>\tools\node\node.exe" "<DEVECO_HOME>\tools\hvigor\bin\hvigorw.js" assembleHap --mode module -p module=entry --no-daemon
   ```

   **For signed builds** (Step 1 detected a signing config — the common case):
   ```bat
   @echo off
   set "PATH=<DEVECO_HOME>\jbr\bin;%PATH%"
   set "JAVA_HOME=<DEVECO_HOME>\jbr"
   set "DEVECO_SDK_HOME=<DEVECO_HOME>\sdk"
   cd /d "<project-dir>"
   "<DEVECO_HOME>\tools\node\node.exe" "<DEVECO_HOME>\tools\hvigor\bin\hvigorw.js" assembleHap --mode module -p module=entry --no-daemon
   ```
   Note: Signed builds need `JAVA_HOME` and `jbr\bin` in PATH because the `SignHap` step spawns `java` as a child process.

   Use backslashes (`\`) in paths inside the `.bat` file (Windows convention).

2. **Run the batch file** via `cmd.exe`:
   ```bash
   cmd.exe //c "<project-dir>/build_temp.bat" 2>&1
   ```

3. **Delete the batch file** after the build completes (success or failure).

- Capture the **full output** into a variable.
- The build command may take 1-3 minutes. Use a timeout of 300000ms (5 minutes).

### 2.2 Check Build Result

- If output contains `BUILD SUCCESSFUL` → **Build succeeded!** Exit the loop, go to Step 3.
- If output contains `ERROR` or `BUILD FAILED` → Parse errors and continue to 2.3.

### 2.3 Parse Errors

Extract error information from the build output. Errors typically appear in these formats:

```
ERROR: <file-path>:<line>:<col> - <error-code>: <message>
```

or

```
ArkTS:ERROR File: <file-path>:<line>:<col>
  <error message>
```

Group errors by file. Focus on **actual errors**, not warnings.

### 2.4 Fix Errors

Read each file that has errors and apply fixes.

> **`build-profile.json5` is caller state.** The only step allowed to modify it is the signing-error branch immediately below, and that branch restores it before this agent returns — on success, on failure, and on hitting the iteration cap alike. Never leave the project's signing configuration altered.

#### Signing-config errors (unsigned build mode only)

Applies when **`--signed` was NOT passed** and the build failed because the product's `signingConfig` reference cannot be satisfied — for example the `material` files (`certpath` / `storeFile` / `profile`) named in `build-profile.json5` do not exist on disk. In signed mode this case is already caught by Step 1.5 and stops the run; here the goal is only to get the code to compile.

1. **Back up** `build-profile.json5` to `build-profile.json5.bf-bak` in the project root before the first edit. Create the backup exactly once per invocation.
2. **Remove only the `signingConfig` reference** from the `products` entry being built. **Keep the `app.signingConfigs` definitions themselves untouched** — they are the project's own configuration.
3. Rebuild. Treat any further failure as an ordinary compile error and continue the loop.
4. **Restore** `build-profile.json5` from the backup and delete the backup file **before this agent returns** — on success (Step 3), on give-up, and on hitting the iteration cap. Then record one line in the report: `signingConfig reference temporarily removed to complete compilation; build-profile.json5 restored`.

Any other reason to edit `build-profile.json5` follows the same back-up / restore rule.

#### Compile errors

Use the error reference table below to identify and fix common issues:

| Error Code / Pattern | Message | Fix |
|---|---|---|
| `arkts-limited-throw` | "throw statements cannot accept values of arbitrary types" | Change `throw err` to `throw (err instanceof Error) ? err : new Error(String(err))` |
| `arkts-no-obj-literals-as-types` | "Object literals cannot be used as type declarations" | Define a named `interface` instead of inline `{ key: Type }` |
| `arkts-no-untyped-obj-literals` | "Object literal must correspond to some explicitly declared class or interface" | Assign to typed variable: `const r: MyInterface = {...}; return r;` |
| `arkts-no-any-type` / `any` type usage | "Use explicit types instead of any" | Replace `any` with the correct concrete type or `object` |
| `arkts-no-var` | "Use 'let' or 'const' instead of 'var'" | Replace `var` with `let` or `const` |
| `10903329` | "Unknown resource name 'xxx'" | Verify resource exists in `resources/base/media/` or `element/*.json`. Use `layered_image` as fallback for missing images. **Special case**: `$r('sys.media.ohos_ic_public_xxx')` references system icons — replace with `$r('app.media.ic_public_xxx')` and add the icon file to `resources/base/media/` |
| `10505001` | "Resource[] is not assignable to ResourceColor" | Remove array brackets: `.fontColor($r('app.color.x'))` not `.fontColor([$r('app.color.x')])` |
| `00303221` | "permission must be a value that is predefined within the SDK" | Remove invalid permission from `module.json5`. See valid permissions list below |
| Missing import | "Cannot find name 'xxx'" | Add the correct import (see import reference below) |
| Missing `async` | "await expression requires async function" | Add `async` to the enclosing function |
| Missing `build()` | "@Component must have build() method" | Add a `build() {}` method to the @Component struct |
| Type mismatch | Various type errors | Fix the type annotation or cast appropriately |
| Duplicate identifier | "Duplicate identifier 'xxx'" | Remove or rename the duplicate declaration |

**For errors NOT in the table above**: Read the error message carefully, read the relevant source file, understand the context, and apply an appropriate fix. Use your knowledge of ArkTS/HarmonyOS to determine the correct solution.

### 2.5 Log Progress

After each fix iteration, briefly report:
- Iteration number
- Number of errors found
- Summary of fixes applied
- Whether re-building

Then go back to **2.1** and rebuild.

---

## Step 2.6: Copy HAP to Output Directory

If `output_path` was provided, copy the built HAP file to the output directory after a successful build:

1. **Locate the HAP file** under `<project-dir>/entry/build/default/outputs/default/` by listing what is actually there — do **not** infer the filename from the `--signed` flag. A project whose product references a valid `signingConfig` emits `entry-default-signed.hap` regardless of the flag; one without emits `entry-default-unsigned.hap`.
2. **Copy** the HAP to the output directory:
   ```bash
   cp "<hap_path>" "<output_path>/"
   ```
3. **Verify** the copied file exists in `output_path`.
4. If no matching HAP is found, report the issue in `build-fix-report.md` and note the expected path.

---

## Step 3: Build Success — Write Report and Commit

When the build succeeds (or max iterations reached), write `build-fix-report.md` to the output directory. Include:

1. **Build Status**: SUCCESS / FAILED (max iterations reached)
2. **Build Type**: Signed HAP or Unsigned HAP — read off the filename found in Step 2.6, not inferred from any flag. State the mode detected in Step 1 alongside it (`signed — product references <config>` / `unsigned — project has no signing config`).
3. **Signing** (when a signed HAP was produced): name the signing config from `build-profile.json5` that was used
4. **`build-profile.json5`**: `untouched`, or `signingConfig reference temporarily removed and restored`
5. **Iterations**: How many build-fix cycles were needed
6. **Total Errors Fixed**: Count of errors fixed across all iterations
7. **Summary of Changes**: List of files modified and what was fixed in each
8. **Output HAP Path** (on success): the `.hap` files actually present in `<project>/entry/build/default/outputs/default/` — `entry-default-signed.hap` for a signing-configured project, `entry-default-unsigned.hap` otherwise
8. **Remaining Errors** (on failure): Each error with file, line, message, and analysis

---

## Step 3.5: Git Commit (if code was modified)

After writing `build-fix-report.md`, commit the changes if any source files were modified.

**Condition**: Run this step only when the build succeeded AND total errors fixed > 0 (i.e., at least one file was modified during the fix loop).

1. **Check if the project is in a git repository**:
   ```bash
   cd "<project-dir>" && git rev-parse --is-inside-work-tree
   ```

2. **If yes, commit all changes**:
   ```bash
   cd "<project-dir>"
   git add -A
   git commit -m "fix(build): fix {N} compilation errors

Iterations: {K}
Files modified: {comma-separated list of modified files}
"
   ```
   (where N = total errors fixed, K = number of build-fix iterations)

3. **Capture the commit ID**:
   ```bash
   cd "<project-dir>" && git rev-parse HEAD
   ```

4. **Write commit info** to `<output_path>/build-fix-commit-info.md`:
   ```
   commit_id: <commit_id>
   ```

**If no source files were modified** (build succeeded on first attempt with zero errors):
- Write `<output_path>/build-fix-commit-info.md` with:
  ```
  commit_id: none
  ```

**If not in a git repository**:
- Record issue "Not a git repository — skipped commit" in `build-fix-report.md`.
- Write `<output_path>/build-fix-commit-info.md` with:
  ```
  commit_id: none
  ```

**If `output_path` was not provided**, skip writing `build-fix-commit-info.md`.

---

## Reference: Common HarmonyOS Imports

```typescript
// Network
import { http } from '@kit.NetworkKit';

// Data persistence
import { preferences } from '@kit.ArkData';
import { relationalStore } from '@kit.ArkData';

// UI utilities
import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';

// Ability & Context
import { UIAbility, AbilityConstant, Want } from '@kit.AbilityKit';
import { common } from '@kit.AbilityKit';

// File I/O
import { fileIo } from '@kit.CoreFileKit';

// Logging
import { hilog } from '@kit.PerformanceAnalysisKit';

// JSON parsing — built-in, no import needed
// ArkUI built-in components (Text, Column, Row, List, Button, Image, etc.) — NO import needed
```

## Reference: Valid Permission Names

Commonly used SDK-validated permissions for `module.json5`:

- `ohos.permission.INTERNET`
- `ohos.permission.GET_NETWORK_INFO`
- `ohos.permission.GET_WIFI_INFO`
- `ohos.permission.KEEP_BACKGROUND_RUNNING`
- `ohos.permission.PUBLISH_AGENT_REMINDER`
- `ohos.permission.CAMERA`
- `ohos.permission.MICROPHONE`
- `ohos.permission.APPROXIMATELY_LOCATION`
- `ohos.permission.LOCATION`
- `ohos.permission.READ_MEDIA`
- `ohos.permission.WRITE_MEDIA`
- `ohos.permission.USE_BLUETOOTH`
- `ohos.permission.VIBRATE`

**Note**: `ohos.permission.NOTIFICATION` does NOT exist. When in doubt, omit the permission.

## Reference: ArkTS Strict Mode Rules

All code must comply with ArkTS strict mode:

1. **No `any` type** — Use explicit types or `object`
2. **No `var`** — Only `let` and `const`
3. **No dynamic property access** — Use typed interfaces instead of `obj['key']` on typed objects
4. **`throw` must throw Error instances** — Never `throw 'string'` or `throw unknownVar`
5. **All object literals must match declared interfaces** — No anonymous `{ key: val }` returns without a matching interface
6. **No inline object literal types** — `function(): { a: string }` is forbidden; define a named `interface`
7. **All `@Component` structs must have `build()`** — Missing build method is a compile error
8. **`$r()` resource references validated at compile time** — All referenced resources must exist
9. **`fontColor()` expects `ResourceColor`**, not `Resource[]` — Don't wrap in array brackets (exception: `SymbolGlyph`)
10. **Permission names in `module.json5`** — Must be SDK-predefined values

## Guidelines

- **Timeout**: Individual build commands may take up to 5 minutes. Use a 300000ms timeout.
- **Max iterations**: Stop after 20 iterations to prevent infinite loops. If build still fails after 20 attempts, report the remaining errors.
- **Don't over-fix**: Only fix errors reported by the compiler. Don't proactively refactor unrelated code.
- **Read before edit**: Always read a file before modifying it. Understand the surrounding context.
- **One error can cause many**: A single root-cause fix (like adding a missing interface) may resolve multiple reported errors. After fixing root causes, rebuild to see remaining issues.
- **ohpm errors**: If the build fails because of missing packages, run `ohpm install` again.
- **Quote all paths**: Paths may contain spaces (e.g., `D:\DevEco Studio\...`), always wrap in quotes.
- **Run commands from the project root**: Build commands must execute with `cwd` set to the HarmonyOS project path.
