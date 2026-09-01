# a2h-utg-static-bin for macOS

Native Apple-silicon distribution of the Android static UTG pipeline.

```bash
bin/run_pipeline /path/to/android/project --dry-run
bin/run_pipeline /path/to/android/project
```

The executables are arm64 Mach-O command-line programs with ad-hoc signatures and no `.exe` suffix. The pipeline requires Python 3.9+ with `networkx` for `phase_plan.py` and Node.js 22.18+ for the final converter. See `SKILL.md` for the two-phase worklist/resume workflow and output details.
