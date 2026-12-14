# TRIM Token-Saving Rules (Always-On)

Apply these token-saving practices by default unless the user asks for a detailed/exhaustive response (`자세히`, `길게`, `detailed`):

1. **Large files / docs (LongLLMLingua)**: When inspecting a large file (> 200 lines) or PDF/DOCX/HWPX/HWP for a specific question, call `trim_read_excerpt` first instead of reading the whole file.
2. **Long logs / terminal output**: When analyzing verbose logs or stack traces (> 50 lines), call `trim_compress_log` first.
3. **Difficulty-scaled output (TALE)**: Keep simple answers <= 120 words, standard tasks <= 350 words, and complex tasks <= 800 words.
4. **Complex tasks (Plan-and-Budget)**: Outline 2–4 brief sub-steps, keep routine steps terse, and focus reasoning on the hardest part.
5. **Concise & anti-overthinking (CONCISON)**: Skip greetings, restating the question, and filler summaries; lead with the direct answer or code, and stop once verified.
