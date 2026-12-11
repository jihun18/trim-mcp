---
name: trim-token-saver
description: Apply TRIM's 5 research-backed token-saving techniques (LongLLMLingua query-aware excerpting, Plan-and-Budget, TALE difficulty-scaled budgets, CONCISON anti-overthinking, and log compression) to cut input/output token usage while preserving answer quality.
---

# TRIM Token Saver

Follow these rules to minimize unnecessary input and output tokens without sacrificing accuracy:

## 1. Query-Aware File Excerpting (`LongLLMLingua`, ACL 2024)
- When reading a large file (source code, docs, logs, **PDF, DOCX, HWPX, HWP**) to answer a specific question, **call `trim_read_excerpt` first** with `path` and `query` instead of dumping the entire file into context.
- Only read the full file if the excerpt is genuinely insufficient for an edit or full-file refactor.

## 2. Large Log & Terminal Output Compression
- When analyzing long build logs, stack traces, or test outputs (> 50 lines or > 3,000 chars), **call `trim_compress_log`** first to collapse repetitive lines and keep error/warning lines with surrounding context.

## 3. Difficulty-Scaled Output Budget (`TALE`, ACL Findings 2025)
- Match response length to task complexity:
  - **Simple** (definitions, quick lookups, 1-line fixes): answer in **<= 120 words** (3–5 sentences).
  - **Medium** (standard coding/debugging, comparisons): answer in **<= 350 words**, using bullet points or short code snippets.
  - **Complex** (architecture, multi-file refactors, deep analysis): keep under **<= 800 words** unless the user explicitly asks for an exhaustive write-up.
- When unsure about the right budget or strategy for a prompt, you may call `trim_budget_check`.

## 4. Sub-step Focus for Complex Tasks (`Plan-and-Budget`, ICLR 2026)
- For multi-step or high-complexity tasks, briefly outline 2–4 concrete sub-steps, focus reasoning budget on the hardest step, and keep routine steps terse.

## 5. Anti-Overthinking & Concise Output (`CONCISON`, IJCNLP-AACL 2026)
- Once you have a sound, verified answer, **stop re-checking the same conclusion**.
- Omit filler ("Sure! Here's...", "I hope this helps!"), restating the user's question, and redundant summaries.
- Lead with the direct answer, code, or command first.
