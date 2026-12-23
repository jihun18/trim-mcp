---
name: trim-token-saver
description: Apply TRIM v2.1 quality-preserving token-saving techniques (BM25 + Korean/code excerpting, Korean PDF CMap & EUC-KR parsing, outline/range lossless reading, folder search, ANSI/JSON log compression, cross-chat checkpoints, Plan-and-Budget, TALE, and CONCISON).
---

# TRIM Token Saver (v2.0)

Minimize unnecessary input and output tokens **without sacrificing answer accuracy or deliverable quality**:

## 1. Progressive Lossless File & Folder Reading
- **Folder / Project discovery**: Call `trim_search_files` (`mode="search"` with keywords, or `mode="tree"`) first instead of reading multiple files into context.
- **Large files & docs (code, MD, PDF, DOCX, HWPX, HWP)**:
  - Use `trim_read_excerpt` with `mode="outline"` (~95% savings) to inspect code symbols or document headings with exact line numbers.
  - Use `trim_read_excerpt` with `mode="excerpt"` + `query` to pull BM25-ranked relevant sections with line numbers and heading breadcrumbs.
  - Use `trim_read_excerpt` with `mode="range"` (`startLine`, `endLine`) whenever you need exact, lossless code or clauses before editing or quoting.

## 2. Log, Stack Trace & Lossless JSON Compression
- When analyzing long build/test logs (> 50 lines or > 3,000 chars) or large repetitive JSON arrays, call `trim_compress_log` first. It strips ANSI codes, folds `node_modules` frames, keeps errors/warnings/test summaries, and losslessly compacts JSON object arrays into `_schema` + `_rows`.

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
