---
name: author
description: Implement or revise Pyxis code with the smallest complete change. Use when writing a feature, bug fix, or refactor.
---

# Author

Use [Ponytail](../ponytail/SKILL.md) to choose the simplest complete solution.

- Start from the requested behavior and trace the affected callers.
- Reuse existing code and native features. Add abstractions, options, or dependencies only for a demonstrated need.
- Avoid repeated work in the actual execution path; keep the code readable rather than clever.
- Preserve immutable artifacts, proposal digests, validation, privacy, and accessibility. Never record workflow prompts.
- Finish affected callers and docs. Cover non-trivial fixes with a focused regression test, then run the relevant project checks.
- Review the diff for unrelated code. Report changes, validation, and limits; keep verified lessons in local `learning.md`.
