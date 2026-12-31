---
name: trim-token-saver
description: Apply TRIM v2.14 quality-preserving token-saving techniques (direct PDF page, PPTX slide, XLSX sheet/cellRange & JS/TS symbol reads, BM25/outline/range lossless reading across code & PDF/DOCX/PPTX/XLSX/HWPX/HWP, folder search, server-side filePath & ANSI/diff/JSON/tsc/eslint/pytest log compression with refId raw recovery, cross-chat checkpoints, Plan-and-Budget, TALE, and CONCISON).
---

# TRIM Token Saver (v2.14)

Minimize unnecessary input and output tokens **without sacrificing answer accuracy or deliverable quality**:

## 1. Direct & Progressive Lossless File/Folder Reading
- **Folder discovery**: Call `trim_search_files` (`mode="search"` or `"tree"`) first instead of opening files one by one.
- **Direct jump when location is known (skip extra discovery calls)**:
  - Known PDF page (e.g. `p.N` from `trim_search_files`): call `trim_read_excerpt` with `page`.
  - Known PPTX slide (e.g. `Slide N` from `trim_search_files`): call `trim_read_excerpt` with `slide`.
  - Known XLSX sheet/cell (e.g. `매출!B10` from `trim_search_files`): call `trim_read_excerpt` with `sheet` and/or `cellRange` (e.g. `cellRange="매출!A8:C12"`).
  - Known JS/TS function/class declaration name: call `trim_read_excerpt` with `symbol` (returns exact lines or duplicate candidates).
- **Unknown location in large files & docs (code, MD, PDF, DOCX, PPTX, XLSX, HWPX, HWP)**:
  - Use `mode="outline"` or `mode="excerpt"` + `query`, then lossless `mode="range"` (`startLine`, `endLine`) before editing or quoting.

## 2. Logs, Diffs, JSON & CLI Output (`filePath` & `refId` Raw Recovery)
- Call `trim_compress_log` first for large logs (> 250 lines), `git diff`, repetitive JSON arrays, or verbose `tsc`/`eslint`/`pytest` output — pass `filePath` directly for local log files so the server reads and compresses them before raw text enters context (or pass `text` for inline output). *(For short logs <= 250 lines, a single direct read avoids extra round-trip turn overhead.)*
- When omitted code frames, warnings, or tracebacks are needed, call `trim_compress_log` with the returned `refId` + `startLine`/`endLine` (and `charOffset` if a long line was truncated) to recover the exact raw slice verbatim.

## 3. Difficulty-Scaled Output Budget (`TALE`) — Quality Guardrail
- Match response length to complexity, **never dropping required logic, code, or critical details**:
  - **Simple**: <= 120 words.
  - **Medium**: <= 350 words (bullets / focused code).
  - **Complex**: <= 800 words unless the user asks for an exhaustive write-up (`자세히`, `detailed`).
- Call `trim_budget_check` when unsure about the right effort tier.

## 4. Sub-step Focus (`Plan-and-Budget`), Anti-Overthinking (`CONCISON`) & Checkpoints
- For complex tasks, briefly outline 2–4 sub-steps and spend reasoning budget on the hardest step.
- Omit greetings, question restatement, and redundant closing summaries; lead with the direct answer or code, and stop once verified.
- When a conversation gets long, save a dense handoff with `trim_checkpoint(action="save")` so the user can open a fresh chat and resume via `trim_checkpoint(action="load")` without re-sending old history.
