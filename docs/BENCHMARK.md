# TRIM MCP Scripted Protocol Benchmark (`v2.14.5`)

Reproducible local MCP stdio benchmark measuring two **scripted** comparisons against the same running `mcp-server.js` process across **5 tasks (PDF, TypeScript, `pytest`, PPTX, XLSX)**:
1. **Scripted Multi-Step Flow (`v2.10.0` guidance) → Scripted Direct-Jump Flow (`v2.14.x` guidance)**: measures whether the `autoInstructions` char/token delta is outweighed when the scripted path skips intermediate `excerpt` and `outline` calls in favor of direct `page`, `symbol`, `slide`, and `sheet`/`cellRange` reads. *(Note: this executes predefined call paths, not live stochastic LLM tool selection.)*
2. **Full-Text Reference → TRIM `v2.14.5` Scripted Flow**: compares an assumed full-text baseline (full extracted PDF/PPTX/XLSX text, full TS file, and raw `pytest` log sent directly into context—not live host file upload or native host tool calls) against TRIM's full session cost (`initialize.instructions` + 6-tool `tools/list` schema + tool arguments/responses + `refId` raw re-reads).

Run locally anytime (zero dependencies, Node 22+):
```bash
npm run bench
# or JSON output:
node scripts/benchmark.js --json
```

---

## Fixtures & Ground-Truth Checks (1 representative fixture per task)

| Task | Fixture | Ground-Truth Answer, Citation & Warning Checked |
|---|---|---|
| **1. Long PDF Evidence** | 30-page PDF (`policy-manual.pdf`, 29 dense text pages + 1 scanned appendix `p.30`, ~58.6 KB extracted text) | Exact clause (`72 hours for legacy HSM clients`), physical page (`p.23`), and scanned-page disclosure (`p.30` `ocr-needed`) |
| **2. Large TS Declaration** | 599-line TypeScript module (`billing-engine.ts`, 18 functions + 18 classes + target `reconcileInvoice`) | Exact logic (`lateFeeBps ?? 250`, `graceDays ?? 7`) and exact line range (`L454-L470`) |
| **3. Failing `pytest` Log** | 160-line verbose ANSI `pytest` run (`120 PASSED`, 1 collection error, 2 failures) | Collection error (`ModuleNotFoundError: No module named 'nonexistent_pkg'`), failing test (`test_divide_zero`), and verbatim traceback line (`>       assert result == 4`) recovered via `refId` |
| **4. Multi-Slide PPTX Deck** | 18-slide PPTX (`board-deck.pptx`, 17 dense slides + table & speaker note on `Slide 12` + image-only `Slide 18`) | Exact table + speaker note (`$4.82M`, `118%`), exact physical slide citation (`Slide 12`), and image-only slide warning preserved (`Slide 18` / `pptx-visual-media`) |
| **5. Multi-Sheet XLSX Workbook** | 2-sheet XLSX (`q4-financials.xlsx`, `Sales` 220 rows + `OpsLog` 80 rows, `[h]:mm:ss` custom format) | Exact target row (`Seoul-HQ-Flagship`, `4820000`), elapsed duration (`36:00:00`), and exact sheet/cell citation (`Sales!A142` / `Sales!A140:D145`) |

---

## 1. Scripted Multi-Step (`v2.10.0`) → Scripted Direct-Jump (`v2.14.5`) (5-Task Session)

*All token figures are local estimates (`[est.]`, `estimateTokens`: `ko*0.75 + other*0.28`). Exact PDF totals vary slightly by environment and PDF engine (e.g., `builtin` vs. Linux Poppler `pdftotext`). Figures below are from Linux Node 22 (`pdfEngine=builtin`).*

| Profile | `autoInstructions` (`v2.10.0` → `v2.14.5`) | Instr. Delta `[est.]` | `tools/list` Schema `[est.]` | Scripted Calls | `filePath` Log Total `[est.]` (`multi` → `direct`) | Inline `text` Log Turn-1 Total `[est.]` *(incl. raw log arg)* | vs. Full-Text Ref (`37,649`) *(`filePath` / inline `text`)* |
|---|---|---:|---:|---:|---:|---:|---:|
| **`claude`** | `582` → `646` chars | **+18 tok** | 1,551 tok | `13` → `9` | `6,632` → **`4,225` tok** (-2,407) | **8,076 tok** | **-89% / -79%** |
| **`antigravity`** | `381` → `498` chars | **+32 tok** | 1,429 tok | `13` → `9` | `6,750` → **`3,982` tok** (-2,768) | **7,834 tok** | **-89% / -79%** |
| **`gemini`** | `273` → `482` chars | **+59 tok** | 1,504 tok | `13` → `9` | `7,368` → **`4,053` tok** (-3,315) | **7,905 tok** | **-89% / -79%** |
| **`chatgpt`** | `340` → `469` chars | **+36 tok** | 1,507 tok | `13` → `9` | `6,700` → **`4,052` tok** (-2,648) | **7,904 tok** | **-89% / -79%** |

**Takeaway:** When the model follows the direct-jump path across PDF, TS, PPTX, and XLSX, skipping intermediate `excerpt`/`outline` calls cuts tool calls from **13 → 9** and saves **`2,407–3,315 est. tokens`**—far outweighing the `+18` to `+59 est. token` instruction delta.

---

## 2. Full-Text Reference → TRIM `v2.14.5` Scripted Flow (Per-Task, `claude` Profile)

*`Cold 1-Task` charges the entire `1,732 est. tokens` (`181` instructions + `1,551` 6-tool schema) against a single task.*

| Task | Accuracy, Citation & Warnings | Full-Text Reference `[est.]` | Multi-Step (`v2.10.0` flow) | Direct-Jump (`v2.14.5` flow) | Tool I/O Savings | Cold 1-Task Total *(incl. 1,732 overhead)* |
|---|---:|---:|---:|---:|---:|---:|
| **30-page PDF (`p.23` + `p.30` scan)** | **PASS** | 16,404 tok | 3 calls / 1,208 tok | 2 calls / **806 tok** | **-95%** | **2,538 tok (-85%)** |
| **599-line TS (`reconcileInvoice`)** | **PASS** | 4,633 tok | 2 calls / 1,385 tok | 1 call / **315 tok** | **-93%** | **2,047 tok (-56%)** |
| **160-line `pytest` (A: `filePath` → `refId`, incl. path arg)** | **PASS** | 3,479 tok | 2 calls / 320 tok | 2 calls / **320 tok** | **-91%** | **2,052 tok (-41%)** |
| **160-line `pytest` (B: inline `text` → `refId`, incl. raw `text` arg)** | **PASS** | 3,479 tok | 2 calls / 4,171 tok | 2 calls / **4,171 tok** | **+20% on turn 1** *(saves on later turns)* | **5,903 tok (+70% on turn 1)** |
| **18-slide PPTX (`Slide 12` + `Slide 18` image)** | **PASS** | 7,692 tok | 3 calls / 1,518 tok | 2 calls / **764 tok** | **-90%** | **2,496 tok (-68%)** |
| **2-sheet XLSX (`Sales!A140:D145` + `36:00:00`)** | **PASS** | 5,441 tok | 3 calls / 487 tok | 2 calls / **288 tok** | **-95%** | **2,020 tok (-63%)** |

---

## Methodology & Scope Limits

1. **Local token estimates (`[est.]`)**: Computed deterministically via `estimateTokens()` (`ko*0.75 + other*0.28`), not provider BPE/SentencePiece billing APIs. Exact character counts are emitted by `node scripts/benchmark.js --json`.
2. **Scripted paths, not live LLM sampling**: `scripts/benchmark.js` drives real JSON-RPC calls against `mcp-server.js` to verify exact protocol payloads, separate search vs. direct-read assertions (including per-slide warning isolation on PPTX), and local MCP I/O latency (`~60–75 ms` across all 5 tasks). Actual host tool-selection rates and remote LLM latency depend on the host model.
3. **Log compression paths (Path A vs. Path B)**:
   - **Path A (`320 tok`, `-91%`)** executes the real `trim_compress_log({ filePath })` → `trim_compress_log({ refId })` RPC flow, including all JSON-RPC argument and response tokens (server reads & compresses the log file from disk before raw text enters context).
   - **Path B (`4,171 tok`, `+20%` on turn 1)** executes the real `trim_compress_log({ text })` → `trim_compress_log({ refId })` RPC flow, including the JSON-serialized raw `text` argument when the model itself pastes a raw log into context. In that case, turn 1 costs more than raw paste; savings accrue only if the raw log is dropped or avoided on subsequent turns.
4. **No universal break-even rule**: This benchmark tests one representative fixture per task. Actual break-even depends on line length, how much excerpt/code needs to be read, how many follow-up `range`/`refId` calls occur, and how many tasks share the session's fixed `~1,560–1,732 est. token` instructions + schema cost.

---

## 3. Live Real-API A/B Measurements (`scripts/live-ab-bench.js`, Windows)

Unlike the scripted local estimates above, `node scripts/live-ab-bench.js` runs **real provider-billed API sessions** (`codex exec --json` and `agy --output-format stream-json --dangerously-skip-permissions --print`) on identical plain natural-language prompts (zero tool names mentioned) comparing **A (Baseline, TRIM disabled)** vs. **B (TRIM + `AGENTS.md` enabled)**:

| Host | Task | Baseline Real API Total (in/out) | TRIM Real API Total (in/out) | Real API Delta | Wall Time (A → B) | Accuracy (A / B) |
|---|---|---:|---:|---:|---:|---:|
| **Codex CLI** | 30-page PDF (`p.23` + `p.30` scan) | `117,309` (`116,695` / `614`) | `62,831` (`62,493` / `338`) | **-46%** | `32.1s → 19.4s` | **PASS / PASS** |
| **Codex CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `101,665` (`101,082` / `583`) | `83,504` (`83,244` / `260`) | **-18%** | `30.3s → 16.2s` | **PASS / PASS** |
| **Codex CLI** | 160-line short `pytest` log | `41,018` (`40,654` / `364`) | `83,532` (`83,133` / `399`) | `+104%` | `14.7s → 19.3s` | **PASS / PASS** |
| **Antigravity CLI** | 30-page PDF (`p.23` + `p.30` scan) | `36,460` (`33,857` / `2,603`) | `26,322` (`24,196` / `2,126`) | **-28%** | `36.3s → 35.3s` | **PASS / PASS** |
| **Antigravity CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `16,002` *(exited `status=3`)* | `26,843` (`24,951` / `1,892`) | *Baseline failed* | `14.0s → 32.9s` | **FAIL / PASS** |
| **Antigravity CLI** | 160-line short `pytest` log | `22,854` (`20,895` / `1,959`) | `26,499` (`24,651` / `1,848`) | `+16%` | `23.1s → 30.1s` | **PASS / PASS** |

**Key Takeaways from Real-API A/B Testing:**
1. **Large/Office documents (PDF & XLSX)** show strong real-API savings and speedups (**-18% to -46%** real API tokens, up to **1.9× faster** on Codex, and resolving Antigravity's baseline XLSX failure with exact `Sales!C142`/`Sales!D142` `36:00:00` citations).
2. **Short logs (`<= 250` lines)** can cost *more* total API tokens when a `compress` + `refId` two-turn round-trip adds an extra host system-prompt turn (`~20K` tokens/turn on Codex). Based on this measurement, TRIM's auto-use rules (`rules/AGENTS.md`, `skills/trim-token-saver/SKILL.md`, `install.js`) now recommend `trim_compress_log` for **large logs (`> 250 lines`)** and direct single-turn reads for short logs.
