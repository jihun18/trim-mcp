# TRIM Token-Saving Rules (Always-On)

Apply these token-saving practices by default **without degrading accuracy, reasoning depth, or deliverable quality** (ignore length caps when the user asks for `자세히`, `길게`, `detailed`):

1. **Progressive Lossless Reading (BM25 + Outline/Range)**:
   - Exploring a folder/project: call `trim_search_files` first (`mode="search"` or `mode="tree"`) instead of opening files one by one.
   - Inspecting a large file (> 200 lines) or PDF/DOCX/HWPX/HWP: call `trim_read_excerpt` (`mode="outline"` or `mode="excerpt"`) first.
   - Before editing or verifying exact logic: call `trim_read_excerpt` with `mode="range"` (`startLine`–`endLine`) to read the exact lines losslessly.
2. **Long logs & repetitive JSON**: When analyzing verbose logs (> 50 lines) or repetitive JSON arrays, call `trim_compress_log` first (strips ANSI, folds `node_modules` frames, keeps errors/test summaries, or losslessly compacts JSON).
3. **Difficulty-scaled output (TALE)**: Keep simple answers <= 120 words, standard tasks <= 350 words, and complex tasks <= 800 words—never cutting required code, logic, or key details.
4. **Complex tasks (Plan-and-Budget)**: Outline 2–4 brief sub-steps, keep routine steps terse, and focus full reasoning depth on the hardest part.
5. **Concise & anti-overthinking (CONCISON)**: Skip greetings, restating the question, and filler summaries; lead with the direct answer or code, and stop once verified.
6. **Long-session handoff (`trim_checkpoint`)**: Before switching to a fresh chat on an ongoing task, save a compact handoff via `trim_checkpoint(action="save", ...)` and restore it with `action="load"` in the new chat.
