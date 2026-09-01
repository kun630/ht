"""Resolve how one stage invokes a sibling stage, in source AND compiled form.

Four stages drive other stages as child processes (`run_pipeline` drives all of
them, `compose_overlay` re-runs `compose_nav`, `activity_widgets` re-runs the two
widget scanners, `run_pipeline` also calls the Node converter). Spelled directly
that is `[sys.executable, HERE/<name>.py]`, and BOTH halves of that are wrong
once the stage is a compiled binary:

  * `sys.executable` is not the running program. Under Nuitka onefile it points
    at the *unpacked* `python.exe` inside a per-run temp dir, so handing it a
    `.py` path would start a fresh interpreter that has none of the bundled
    modules — and there is no `.py` on disk to hand it anyway.
  * `__file__` is that same temp dir, so it cannot locate the sibling binaries
    either. `sys.argv[0]` is the only handle on the real install directory.

Measured, not assumed (Nuitka 4.1.3, onefile, Windows):

    sys.executable  C:\\...\\Temp\\onefile_56600_569064_YFfQiT5R6FQ\\python.exe
    __file__        C:\\...\\Temp\\onefile_56600_569064_YFfQiT5R6FQ\\probe.py
    sys.argv[0]     C:\\...\\bin\\probe.exe          <-- the install dir
    sys.frozen      unset                            <-- do NOT test for this

`sys.frozen` is a PyInstaller convention; Nuitka does not set it. The reliable
marker is the `__compiled__` global, which Nuitka injects into every compiled
module — including this one.

Keeping the decision here means the call sites read the same in both worlds and
the source tree stays directly runnable, so there is no packaged fork to
maintain in parallel.
"""
import os
import shutil
import sys

# Nuitka injects `__compiled__` per module; `sys.frozen` is never set (see above).
COMPILED = "__compiled__" in globals()

_SCRIPTS = os.path.dirname(os.path.abspath(__file__))


def bin_dir() -> str:
    """Directory holding the sibling stages.

    Compiled: the real install dir, from `argv[0]` — `__file__` is a temp dir.
    Source: this `scripts/` dir.
    """
    if not COMPILED:
        return _SCRIPTS
    argv0 = sys.argv[0]
    if argv0:
        d = os.path.dirname(os.path.abspath(argv0))
        if d:
            return d
    # argv[0] empty/relative and unresolvable (embedded launcher): the process
    # CWD is the best remaining guess, and a wrong guess here surfaces as a
    # plain "stage not found" rather than a silently skipped stage.
    return os.getcwd()


def stage_argv(name: str, *args) -> list:
    """argv to run stage `name` (no extension) as a child process.

    `phase_plan` is always invoked as Python source (not compiled) because it
    bundles networkx, which takes >15 minutes to compile — kept as .py + the
    networkx install requirement in the distribution notes.
    """
    if COMPILED and name == "phase_plan":
        # The macOS distribution keeps this networkx-based stage as source.
        # A Nuitka onefile executable cannot use its own sys.executable as a
        # Python interpreter, so resolve the user's Python 3 from PATH and run
        # the source file installed beside the stage binaries.
        python = os.environ.get("PYTHON3") or shutil.which("python3")
        if not python:
            raise RuntimeError("python3 is required for phase_plan")
        argv = [python, os.path.join(bin_dir(), "phase_plan.py")]
    elif COMPILED:
        # Native macOS command-line executables conventionally have no suffix.
        argv = [os.path.join(bin_dir(), name)]
    else:
        argv = [sys.executable, os.path.join(_SCRIPTS, name + ".py")]
    return argv + [str(a) for a in args]


def node_converter_argv(*args) -> list:
    """argv for the Node `ui_elements.json` converter.

    Compiled: the minified `.mjs` ships beside the binaries. Source: the `.ts`
    under `tools/`, which Node runs directly via type-erasure (>= 22.18).
    """
    if COMPILED:
        script = os.path.join(bin_dir(), "convert_static_utg_to_ui_elements.mjs")
    else:
        script = os.path.join(os.path.dirname(_SCRIPTS), "tools",
                              "convert_static_utg_to_ui_elements.ts")
    return ["node", script] + [str(a) for a in args]


def guard_main(main) -> None:
    """Run `main()` as a stage entry point; exit non-zero on an unhandled fault.

    A returned int is an exit code (`audit.main()` returns 1 on findings, and
    its source spells that `sys.exit(main())`), so it is propagated rather than
    discarded — dropping it would turn every audit finding into a silent pass.

    In compiled form an unexpected crash prints one line instead of a
    traceback: a traceback names the source file, line and function of every
    frame, which is most of what compiling the stage was meant to withhold.
    `SystemExit` (argument and usage errors) passes through untouched, and
    `UTG_DEBUG=1` restores the full traceback for support.
    """
    if not COMPILED or os.environ.get("UTG_DEBUG") == "1":
        sys.exit(main())
    try:
        sys.exit(main())
    except (SystemExit, KeyboardInterrupt):
        raise
    except BaseException as e:                       # noqa: BLE001
        stage = os.path.basename(sys.argv[0] or "stage")
        print(f"{stage}: internal error: {type(e).__name__}: {e}",
              file=sys.stderr)
        print(f"{stage}: re-run with UTG_DEBUG=1 for details",
              file=sys.stderr)
        sys.exit(1)
