# TRIM MCP Scripted Protocol Benchmark (`v2.14.7`)

For the research sources and the planned comparison of host-default reading, fixed page retrieval, and TRIM, see the [document QA experiment plan](DOCUMENT_QA_EXPERIMENT.md).

Reproducible local MCP stdio benchmark measuring two **scripted** comparisons against the same running `mcp-server.js` process across **5 tasks (PDF, TypeScript, `pytest`, PPTX, XLSX)**:
1. **Scripted Multi-Step Flow (`v2.10.0` guidance) → Scripted Direct-Jump Flow (`v2.14.x` guidance)**: measures whether the `autoInstructions` char/token delta is outweighed when the scripted path skips intermediate `excerpt` and `outline` calls in favor of direct `page`, `symbol`, `slide`, and `sheet`/`cellRange` reads. *(Note: this executes predefined call paths, not live stochastic LLM tool selection.)*
2. **Full-Text Reference → TRIM `v2.14.7` Scripted Flow**: compares an assumed full-text baseline (full extracted PDF/PPTX/XLSX text, full TS file, and raw `pytest` log sent directly into context—not live host file upload or native host tool calls) against TRIM's full session cost (`initialize.instructions` + 6-tool `tools/list` schema + tool arguments/responses + `refId` raw re-reads).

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

## 1. Scripted Multi-Step (`v2.10.0`) → Scripted Direct-Jump (`v2.14.7`) (5-Task Session)

*All token figures are local estimates (`[est.]`, `estimateTokens`: `ko*0.75 + other*0.28`). Exact PDF totals vary slightly by environment and PDF engine (e.g., `builtin` vs. Linux Poppler `pdftotext`). Figures below are from Linux Node 22 (`pdfEngine=builtin`).*

| Profile | `autoInstructions` (`v2.10.0` → `v2.14.7`) | Instr. Delta `[est.]` | `tools/list` Schema `[est.]` | Scripted Calls | `filePath` Log Total `[est.]` (`multi` → `direct`) | Inline `text` Log Turn-1 Total `[est.]` *(incl. raw log arg)* | vs. Full-Text Ref (`37,649`) *(`filePath` / inline `text`)* |
|---|---|---:|---:|---:|---:|---:|---:|
| **`claude`** | `582` → `646` chars | **+18 tok** | 1,656 tok | `13` → `9` | `6,875` → **`4,468` tok** (-2,407) | **8,319 tok** | **-88% / -78%** |
| **`antigravity`** | `381` → `498` chars | **+32 tok** | 1,535 tok | `13` → `9` | `6,994` → **`4,226` tok** (-2,768) | **8,078 tok** | **-89% / -79%** |
| **`gemini`** | `273` → `482` chars | **+59 tok** | 1,609 tok | `13` → `9` | `7,611` → **`4,296` tok** (-3,315) | **8,148 tok** | **-89% / -78%** |
| **`chatgpt`** | `340` → `469` chars | **+36 tok** | 1,613 tok | `13` → `9` | `6,944` → **`4,296` tok** (-2,648) | **8,148 tok** | **-89% / -78%** |

**Takeaway:** When the model follows the direct-jump path across PDF, TS, PPTX, and XLSX, skipping intermediate `excerpt`/`outline` calls cuts tool calls from **13 → 9** and saves **`2,407–3,315 est. tokens`**—far outweighing the `+18` to `+59 est. token` instruction delta.

---

## 2. Full-Text Reference → TRIM Scripted Flow (Per-Task, `claude` Profile)

*`Cold 1-Task` charges the entire `1,837 est. tokens` (`181` instructions + `1,656` 6-tool schema) against a single task.*

| Task | Accuracy, Citation & Warnings | Full-Text Reference `[est.]` | Multi-Step (`v2.10.0` flow) | Direct-Jump (`v2.14.7` flow) | Tool I/O Savings | Cold 1-Task Total *(incl. 1,837 overhead)* |
|---|---:|---:|---:|---:|---:|---:|
| **30-page PDF (`p.23` + `p.30` scan)** | **PASS** | 16,404 tok | 3 calls / 1,208 tok | 2 calls / **806 tok** | **-95%** | **2,643 tok (-84%)** |
| **599-line TS (`reconcileInvoice`)** | **PASS** | 4,633 tok | 2 calls / 1,385 tok | 1 call / **315 tok** | **-93%** | **2,152 tok (-54%)** |
| **160-line `pytest` (A: `filePath` → `refId`, incl. path arg)** | **PASS** | 3,479 tok | 2 calls / 458 tok | 2 calls / **458 tok** | **-87%** | **2,295 tok (-34%)** |
| **160-line `pytest` (B: inline `text` → `refId`, incl. raw `text` arg)** | **PASS** | 3,479 tok | 2 calls / 4,309 tok | 2 calls / **4,309 tok** | **+24% on turn 1** *(saves on later turns)* | **6,146 tok (+77% on turn 1)** |
| **18-slide PPTX (`Slide 12` + `Slide 18` image)** | **PASS** | 7,692 tok | 3 calls / 1,518 tok | 2 calls / **764 tok** | **-90%** | **2,601 tok (-66%)** |
| **2-sheet XLSX (`Sales!A140:D145` + `36:00:00`)** | **PASS** | 5,441 tok | 3 calls / 487 tok | 2 calls / **288 tok** | **-95%** | **2,125 tok (-61%)** |

---

## Methodology & Scope Limits

1. **Local token estimates (`[est.]`)**: Computed deterministically via `estimateTokens()` (`ko*0.75 + other*0.28`), not provider BPE/SentencePiece billing APIs. Exact character counts are emitted by `node scripts/benchmark.js --json`.
2. **Scripted paths, not live LLM sampling**: `scripts/benchmark.js` drives real JSON-RPC calls against `mcp-server.js` to verify exact protocol payloads, separate search vs. direct-read assertions (including per-slide warning isolation on PPTX), and local MCP I/O latency (`~64–70 ms` across all 5 tasks). Actual host tool-selection rates and remote LLM latency depend on the host model.
3. **Log compression paths (Path A vs. Path B)**:
   - **Path A (`458 tok`, `-87%`)** executes the real `trim_compress_log({ filePath })` → `trim_compress_log({ refId })` RPC flow, including all JSON-RPC argument and response tokens (server reads & compresses the log file from disk before raw text enters context).
   - **Path B (`4,309 tok`, `+24%` on turn 1)** executes the real `trim_compress_log({ text })` → `trim_compress_log({ refId })` RPC flow, including the JSON-serialized raw `text` argument when the model itself pastes a raw log into context. In that case, turn 1 costs more than raw paste; savings accrue only if the raw log is dropped or avoided on subsequent turns.
4. **No universal break-even rule**: This benchmark tests one representative fixture per task. Actual break-even depends on line length, how much excerpt/code needs to be read, how many follow-up `range`/`refId` calls occur, and how many tasks share the session's fixed `~1,660–1,837 est. token` instructions + schema cost.

---

## 3. Live Real-API A/B Measurements (`scripts/live-ab-bench.js`, Windows)

Unlike the scripted local estimates above, `node scripts/live-ab-bench.js` runs **real provider-billed API sessions** (`codex exec --json` and `agy --output-format stream-json --dangerously-skip-permissions --print`) on identical plain natural-language prompts (zero tool names mentioned) comparing **A (Baseline, TRIM disabled)** vs. **B (TRIM + `AGENTS.md` enabled)**.

### 3a. Binary / Office Documents (PDF & XLSX — single run per task)

| Host | Task | Baseline Real API Total (in/out) | TRIM Real API Total (in/out) | Real API Delta | Wall Time (A → B) | Accuracy (A / B) |
|---|---|---:|---:|---:|---:|---:|
| **Codex CLI** | 30-page PDF (`p.23` + `p.30` scan) | `117,309` (`116,695` / `614`) | `62,831` (`62,493` / `338`) | **-46%** | `32.1s → 19.4s` | **PASS / PASS** |
| **Codex CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `101,665` (`101,082` / `583`) | `83,504` (`83,244` / `260`) | **-18%** | `30.3s → 16.2s` | **PASS / PASS** |
| **Antigravity CLI** | 30-page PDF (`p.23` + `p.30` scan) | `36,460` (`33,857` / `2,603`) | `26,322` (`24,196` / `2,126`) | **-28%** | `36.3s → 35.3s` | **PASS / PASS** |
| **Antigravity CLI** | 2-sheet XLSX (`Sales!A142` + `36:00:00`) | `16,002` *(exited `status=3`)* | `26,843` (`24,951` / `1,892`) | *Baseline failed* | `14.0s → 32.9s` | **FAIL / PASS** |

### 3b. CLI `pytest` Verbatim-Quote & Full-Traceback Logs (3-Run Median, `--runs 3`)

Comparing **Shell Baseline** vs. **`v2.14.6`** *(normalized preview only)* vs. **`v2.14.7`** *(default verbatim `>` & `E` failure lines for `<= 5` failures within `1,200` chars + opt-in `includeTracebacks: true` within `4,000` chars)*:

| Host | Task | Shell Baseline (median) | `v2.14.6` (`refId`) | `v2.14.7` (`refId`) | vs. `v2.14.6` | vs. Shell Baseline | Median Time (Shell → `v2.14.7`) | Accuracy (A / B) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Codex CLI** | 160-line `pytest` (assertion quote) | `61,796` | `83,654` (`1`) | **`62,534`** (`0`) | **-25%** | **+1%** | `17.7s → 15.7s` | **3/3 / 3/3** |
| **Codex CLI** | 1,750-line `pytest` (assertion quote) | `60,321` | `83,751` (`1`) | **`62,716`** (`0`) | **-25%** | **+4%** | `20.7s → 15.9s` | **3/3 / 3/3** |
| **Codex CLI** | 1,750-line `pytest` (full traceback) | `60,227` | `83,971` (`1`) | **`64,948`** (`1`*) | **-23%** | **+8%** | `20.6s → 18.3s` | **3/3 / 3/3** |
| **Antigravity CLI** | 160-line `pytest` (assertion quote) | `23,125` | `26,883` (`1`) | **`24,360`** (`0`) | **-9%** | **+5%** | `28.7s → 31.0s` | **3/3 / 3/3** |
| **Antigravity CLI** | 1,750-line `pytest` (assertion quote) | `24,340` | `27,016` (`1`) | **`24,167`** (`0`) | **-11%** | **-1%** | `29.9s → 25.8s` | **3/3 / 3/3** |
| **Antigravity CLI** | 1,750-line `pytest` (full traceback) | `25,018` | `27,064` (`1`) | **`24,267`** (`0`) | **-10%** | **-3%** | `38.6s → 27.0s` | **3/3 / 3/3** |

*\*Codex `1,750-line full traceback` per-run breakdown: `refId=0` in 1/3 runs (`63,151` tok, 1 call) and `refId=1` in 2/3 runs (`64,948` and `85,200` tok).*

**Key Takeaways from Real-API A/B Testing:**
1. **PDF & XLSX (Office / binary documents):** On tasks where both Baseline and TRIM passed, real API token usage dropped by **18% to 46%** (up to **1.9× faster** on Codex). Separately, Antigravity's XLSX case moved from **Baseline FAIL (`status=3`) → TRIM PASS** with exact `Sales!C142`/`Sales!D142` (`36:00:00`) citations (not counted in the both-PASS token savings range).
2. **CLI `pytest` assertion-quote logs (verbatim failure lines on first call):** Including exact ANSI-stripped `>` and `E` failure lines (preserving indentation and trailing spaces, with raw line numbers outside the lines) eliminated `refId` re-reads on **all assertion-quote runs** (`1 → 0`), cutting TRIM's real API token usage by **25% on Codex** and **9–11% on Antigravity** compared to `v2.14.6` while maintaining 100% accuracy.
3. **CLI `pytest` full-traceback logs (opt-in `includeTracebacks: true`, `4,000`-char budget):**
   - **Antigravity CLI** returned the full multi-frame traceback with **`refId=0` on 3/3 runs**, achieving **-3% real API tokens** vs. shell baseline and cutting median wall time from **`38.6s → 27.0s`**.
   - **Codex CLI** cut median tokens by **-23% vs. `v2.14.6`** (`83,971 → 64,948`), though medians remained **+8% higher** than the shell baseline with `refId=0` in **1/3 runs** (cost improved; automatic opt-in selection consistency remains worth monitoring).
   - Non-shell hosts (e.g., Claude Desktop) and summary-only (non-quote) log prompts were not measured in this live CLI A/B.
