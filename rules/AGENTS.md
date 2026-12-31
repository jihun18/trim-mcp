# TRIM Token-Saving Rules (Always-On)

Apply these token-saving practices by default **without degrading accuracy, reasoning depth, or deliverable quality** (ignore length caps when the user asks for `자세히`, `길게`, `detailed`):

1. **Direct & Progressive Lossless Reading**:
   - Exploring a folder/project: call `trim_search_files` first (`mode="search"` or `mode="tree"`).
   - Known target: jump directly with `trim_read_excerpt` — use `page` for PDF (`p.N`), `slide` for PPTX (`Slide N`), `sheet`/`cellRange` for XLSX (`Sheet!Cell`), or `symbol` for JS/TS declarations (skip intermediate outline/excerpt calls).
   - Unknown location in a large file (> 200 lines) or PDF/DOCX/PPTX/XLSX/HWPX/HWP: call `trim_read_excerpt` (`mode="outline"` or `"excerpt"`), then lossless `mode="range"` (`startLine`–`endLine`) before editing.
2. **Large Logs, Diffs, JSON & CLI Output (`filePath` & `refId` recovery)**: For large logs (> 250 lines), `git diff`, repetitive JSON, or verbose `tsc`/`eslint`/`pytest` output, call `trim_compress_log` first (pass `filePath` directly for log files on disk before reading raw text, or `text`); when omitted frames/tracebacks are needed, re-read only that raw span via `refId` + `startLine`/`endLine`. *(For short logs <= 250 lines, a single direct read is cheaper than a compress + `refId` round-trip.)*
3. **Difficulty-scaled output (TALE)**: Keep simple answers <= 120 words, standard tasks <= 350 words, and complex tasks <= 800 words—never cutting required code, logic, or key details.
4. **Complex tasks (Plan-and-Budget)**: Outline 2–4 brief sub-steps, keep routine steps terse, and focus full reasoning depth on the hardest part.
5. **Concise & anti-overthinking (CONCISON)**: Skip greetings, restating the question, and filler summaries; lead with the direct answer or code, and stop once verified.
6. **Long-session handoff (`trim_checkpoint`)**: Before switching to a fresh chat on an ongoing task, save a compact handoff via `trim_checkpoint(action="save", ...)` and restore it with `action="load"` in the new chat.
